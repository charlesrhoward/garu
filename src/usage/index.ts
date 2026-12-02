import { loadPricing } from "../pricing"
import type { AgentUsage, CollectorOptions, TokenMetrics } from "../types"
import { collectClaudeUsage } from "./claude"
import { collectCodexUsage } from "./codex"
import { collectOpenCodeUsage } from "./opencode"
import { addUsage, emptyUsage, summarizeAgent } from "./usage"

export async function collectTokenUsage(options: CollectorOptions = {}): Promise<TokenMetrics> {
  const now = options.now ?? new Date()
  const pricingResult = options.pricing
    ? { pricing: options.pricing, warnings: [] }
    : await loadPricing(options)
  const collectorOptions = { ...options, pricing: pricingResult.pricing ?? undefined }
  const identities = new Set<string>()
  const safe = (name: string, work: Promise<AgentUsage>) => work.catch((error: Error) =>
    summarizeAgent(name, 0, [], now, [error.message], collectorOptions.pricing))
  const [claude, codex] = await Promise.all([
    safe("Claude Code", collectClaudeUsage(collectorOptions, identities)),
    safe("Codex", collectCodexUsage(collectorOptions)),
  ])
  const agents = [claude, codex, await safe("OpenCode", collectOpenCodeUsage(collectorOptions, identities))]
  const last24Hours = emptyUsage()
  const last7Days = emptyUsage()
  const last30Days = emptyUsage()

  for (const agent of agents) {
    addUsage(last24Hours, agent.last24Hours)
    addUsage(last7Days, agent.last7Days)
    addUsage(last30Days, agent.last30Days)
  }

  return {
    last24Hours,
    last7Days,
    last30Days,
    agents,
    pricingSource: pricingResult.pricing?.source ?? null,
    unpricedModels: [...new Set(agents.flatMap((agent) => agent.unpricedModels))].sort(),
    warnings: pricingResult.warnings,
  }
}
