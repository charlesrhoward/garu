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

async function runGitHub(args: string[]): Promise<string> {
  const process = Bun.spawn(["gh", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...globalThis.process.env, GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat" },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  if (exitCode !== 0) throw new Error(stderr.trim() || `gh exited with status ${exitCode}`)
  return stdout
}

async function fetchRest(account: string, since: Date): Promise<{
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
  return { pullRequests, truncated: pullRequests.length === 1000, source: "rest" }
}

async function fetchGraphQL(account: string, since: Date): Promise<{
  pullRequests: GitHubPullRequest[]
  truncated: boolean
  source: "graphql"
}> {
  const query = `is:pr is:merged author:${account} merged:>=${since.toISOString()} sort:updated-desc`
  const pullRequests: GitHubPullRequest[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  let hasNextPage = true

  while (hasNextPage && pullRequests.length < 1000) {
    const args = ["api", "graphql", "-f", `query=${SEARCH_QUERY}`, "-f", `q=${query}`]
    if (cursor) args.push("-f", `cursor=${cursor}`)
    const response = JSON.parse(await runGitHub(args)) as GraphQLResponse
    const search = response.data?.search
    if (!search) throw new Error("GraphQL returned no search data")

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
    if (!cursor) break
  }

  return { pullRequests, truncated: hasNextPage, source: "graphql" }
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
  const account = (await runGitHub(["api", "user", "--jq", ".login"])).trim()
  let result: Awaited<ReturnType<typeof fetchRest>> | Awaited<ReturnType<typeof fetchGraphQL>>

  try {
    result = await fetchGraphQL(account, since)
  } catch (graphqlError) {
    try {
      result = await fetchRest(account, since)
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
