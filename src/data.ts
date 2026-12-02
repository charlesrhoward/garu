import { collectGitHub } from "./github"
import type { CollectorOptions, StandupData } from "./types"
import { collectTokenUsage } from "./usage"
import { DAY_MS } from "./usage/usage"

export async function collectStandupData(options: CollectorOptions = {}): Promise<StandupData> {
  const now = options.now ?? new Date()
  const [githubResult, tokens] = await Promise.all([
    collectGitHub(options).then(
      (github) => ({ github, warning: null }),
      (error: unknown) => ({ github: null, warning: `GitHub: ${(error as Error).message}` }),
    ),
    collectTokenUsage(options),
  ])
  const warnings = [...tokens.warnings, ...tokens.agents.flatMap((agent) => agent.warnings)]
  if (githubResult.warning) warnings.push(githubResult.warning)
  if (githubResult.github?.truncated) {
    warnings.push("GitHub: the 30-day result reached the 1,000 PR search limit")
  }

  return {
    generatedAt: now.toISOString(),
    windowStart: new Date(now.getTime() - 30 * DAY_MS).toISOString(),
    github: githubResult.github,
    tokens,
    warnings,
  }
}
