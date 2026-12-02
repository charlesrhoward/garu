import { spawn } from "node:child_process"
import type { CollectorOptions, GitHubMetrics, RepositoryShipping, ShippingWindow } from "./types"
import { DAY_MS } from "./usage/usage"

interface GitHubPullRequest {
  number?: number
  closedAt: string
  repository: {
    nameWithOwner: string
  }
}

interface GraphQLResponse {
  data?: {
    search?: {
      issueCount?: number
      pageInfo: {
        hasNextPage: boolean
        endCursor: string | null
      }
      nodes: ({
        __typename: string
        number?: number
        mergedAt?: string
        repository?: {
          nameWithOwner: string
        }
      } | null)[]
    }
  }
}

const SEARCH_QUERY = `query($q: String!, $cursor: String) {
  search(type: ISSUE, query: $q, first: 100, after: $cursor) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes {
      __typename
      ... on PullRequest {
        number
        mergedAt
        repository { nameWithOwner }
      }
    }
  }
}`

type Run = (args: string[]) => Promise<string>

function githubRunner(signal: AbortSignal): Run {
  return async (args) => {
    signal.throwIfAborted()
    return new Promise<string>((resolve, reject) => {
      const grouped = process.platform !== "win32"
      const child = spawn("gh", args, { detached: grouped, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, GH_NO_UPDATE_NOTIFIER: "1", GH_PROMPT_DISABLED: "1", GH_PAGER: "cat" } })
      const stdout: Buffer[] = [], stderr: Buffer[] = []
      const abort = () => {
        try {
          if (grouped && child.pid) process.kill(-child.pid, "SIGKILL")
          else child.kill("SIGKILL")
        } catch { /* Already exited. */ }
        reject(new Error("GitHub collection cancelled or timed out"))
      }
      signal.addEventListener("abort", abort, { once: true })
      child.stdout.on("data", chunk => stdout.push(chunk))
      child.stderr.on("data", chunk => stderr.push(chunk))
      child.on("error", reject)
      child.on("close", code => {
        signal.removeEventListener("abort", abort)
        if (code === 0) resolve(Buffer.concat(stdout).toString())
        else reject(new Error(Buffer.concat(stderr).toString().trim() || `gh exited with status ${code}`))
      })
    })
  }
}

async function fetchRest(account: string, since: Date, runGitHub: Run): Promise<{
  pullRequests: GitHubPullRequest[]
  truncated: boolean
  source: "rest"
}> {
  const output = await runGitHub([
    "search",
    "prs",
    "--author",
    account,
    "--merged-at",
    `>=${since.toISOString()}`,
    "--sort",
    "updated",
    "--order",
    "desc",
    "--limit",
    "1000",
    "--json",
    "number,closedAt,repository",
  ])
  const pullRequests = JSON.parse(output) as GitHubPullRequest[]
  const unique = new Map(pullRequests.map(pr => [`${pr.repository.nameWithOwner}#${pr.number}`,pr]))
  return { pullRequests: [...unique.values()], truncated: pullRequests.length >= 1000, source: "rest" }
}

async function fetchGraphQL(account: string, since: Date, runGitHub: Run): Promise<{
  pullRequests: GitHubPullRequest[]
  truncated: boolean
  source: "graphql"
}> {
  const query = `is:pr is:merged author:${account} merged:>=${since.toISOString()} sort:updated-desc`
  const pullRequests: GitHubPullRequest[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  const cursors = new Set<string>()
  let count = 0
  let hasNextPage = true

  while (hasNextPage && pullRequests.length < 1000) {
    const args = ["api", "graphql", "-f", `query=${SEARCH_QUERY}`, "-f", `q=${query}`]
    if (cursor) args.push("-f", `cursor=${cursor}`)
    let response: GraphQLResponse
    try {
      response = JSON.parse(await runGitHub(args)) as GraphQLResponse
    } catch (error) {
      if (pullRequests.length) break
      throw error
    }
    const search = response.data?.search
    if (!search) throw new Error("GraphQL returned no search data")

    count = Math.max(count,search.issueCount ?? 0)
    for (const node of search.nodes) {
      if (node?.__typename !== "PullRequest" || !node.mergedAt || !node.repository) continue
      const key = `${node.repository.nameWithOwner}#${node.number ?? pullRequests.length}`
      if (seen.has(key)) continue
      seen.add(key)
      pullRequests.push({
        number: node.number,
        closedAt: node.mergedAt,
        repository: node.repository,
      })
    }
    hasNextPage = search.pageInfo.hasNextPage
    cursor = search.pageInfo.endCursor
    if (!cursor || cursors.has(cursor) || cursors.size >= 9) break
    cursors.add(cursor)
  }

  return { pullRequests, truncated: hasNextPage || count > pullRequests.length, source: "graphql" }
}

function summarizeWindow(
  pullRequests: GitHubPullRequest[],
  sinceMs: number,
  nowMs: number,
): ShippingWindow {
  const repositories = new Map<string, number>()
  let mergedPrs = 0

  for (const pullRequest of pullRequests) {
    const mergedAt = Date.parse(pullRequest.closedAt)
    if (!Number.isFinite(mergedAt) || mergedAt < sinceMs || mergedAt > nowMs + 5 * 60 * 1000) continue

    mergedPrs++
    const name = pullRequest.repository.nameWithOwner
    repositories.set(name, (repositories.get(name) ?? 0) + 1)
  }

  const topRepositories: RepositoryShipping[] = [...repositories]
    .map(([name, count]) => ({ name, mergedPrs: count }))
    .sort((left, right) => right.mergedPrs - left.mergedPrs || left.name.localeCompare(right.name))
    .slice(0, 10)

  return { mergedPrs, topRepositories }
}

export async function collectGitHub(options: CollectorOptions = {}): Promise<GitHubMetrics> {
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const since = new Date(nowMs - 30 * DAY_MS)
  const deadline = AbortSignal.timeout(15000)
  const runGitHub = githubRunner(options.signal ? AbortSignal.any([deadline,options.signal]) : deadline)
  const account = (await runGitHub(["api","graphql","-f","query={ viewer { login } }","--jq",".data.viewer.login"])
    .catch(() => runGitHub(["api","user","--jq",".login"]))).trim()
  let result: Awaited<ReturnType<typeof fetchRest>> | Awaited<ReturnType<typeof fetchGraphQL>>

  try {
    result = await fetchGraphQL(account, since, runGitHub)
  } catch (graphqlError) {
    try {
      result = await fetchRest(account, since, runGitHub)
    } catch (restError) {
      throw new Error(`${(graphqlError as Error).message}; REST fallback: ${(restError as Error).message}`)
    }
  }

  return {
    account,
    last24Hours: summarizeWindow(result.pullRequests, nowMs - DAY_MS, nowMs),
    last7Days: summarizeWindow(result.pullRequests, nowMs - 7 * DAY_MS, nowMs),
    last30Days: summarizeWindow(result.pullRequests, nowMs - 30 * DAY_MS, nowMs),
    truncated: result.truncated,
    source: result.source,
  }
}
