import type { CollectorOptions, GitHubMetrics, RepositoryShipping } from "./types"
import { DAY_MS } from "./usage/usage"

interface GitHubPullRequest {
  closedAt: string
  repository: {
    nameWithOwner: string
  }
}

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

export async function collectGitHub(options: CollectorOptions = {}): Promise<GitHubMetrics> {
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const since = new Date(nowMs - 7 * DAY_MS)

  const account = (await runGitHub(["api", "user", "--jq", ".login"])).trim()
  const output = await runGitHub([
    "search",
    "prs",
    "--author",
    "@me",
    "--merged-at",
    `>=${since.toISOString()}`,
    "--limit",
    "1000",
    "--json",
    "closedAt,repository",
  ])
  const pullRequests = JSON.parse(output) as GitHubPullRequest[]
  const repositories = new Map<string, number>()
  let last24Hours = 0
  let last7Days = 0

  for (const pullRequest of pullRequests) {
    const mergedAt = Date.parse(pullRequest.closedAt)
    if (!Number.isFinite(mergedAt) || mergedAt < since.getTime() || mergedAt > nowMs + 5 * 60 * 1000) continue

    last7Days++
    if (mergedAt >= nowMs - DAY_MS) last24Hours++
    const name = pullRequest.repository.nameWithOwner
    repositories.set(name, (repositories.get(name) ?? 0) + 1)
  }

  const topRepositories: RepositoryShipping[] = [...repositories]
    .map(([name, mergedPrs]) => ({ name, mergedPrs }))
    .sort((left, right) => right.mergedPrs - left.mergedPrs || left.name.localeCompare(right.name))
    .slice(0, 10)

  return {
    account,
    last24Hours,
    last7Days,
    topRepositories,
    truncated: pullRequests.length === 1000,
  }
}
