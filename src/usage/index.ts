import type { AgentUsage, CollectorOptions, TokenMetrics } from "../types"
import { collectClaudeUsage } from "./claude"
import { collectCodexUsage } from "./codex"
import { collectOpenCodeUsage } from "./opencode"
import { addUsage, emptyUsage, summarizeAgent } from "./usage"

const collectors = [
  ["Claude Code", collectClaudeUsage],
  ["Codex", collectCodexUsage],
  ["OpenCode", collectOpenCodeUsage],
] as const

export async function collectTokenUsage(options: CollectorOptions = {}): Promise<TokenMetrics> {
  const now = options.now ?? new Date()
  const agents = await Promise.all(
    collectors.map(async ([agent, collect]): Promise<AgentUsage> => {
      try {
        return await collect(options)
      } catch (error) {
        return summarizeAgent(agent, 0, [], now, [(error as Error).message])
      }
    }),
  )
  const last24Hours = emptyUsage()
  const last7Days = emptyUsage()
  const last30Days = emptyUsage()

  for (const agent of agents) {
    addUsage(last24Hours, agent.last24Hours)
    addUsage(last7Days, agent.last7Days)
    addUsage(last30Days, agent.last30Days)
  }

  return { last24Hours, last7Days, last30Days, agents }
}
