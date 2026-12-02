import { estimateEventCost } from "../pricing"
import type { AgentUsage, PricingTable, TokenEvent, TokenUsage } from "../types"

export const DAY_MS = 24 * 60 * 60 * 1000

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, estimatedCostUSD: 0 }
}

export function addUsage(target: TokenUsage, usage: TokenUsage): void {
  target.input += usage.input
  target.output += usage.output
  target.reasoning += usage.reasoning
  target.cacheRead += usage.cacheRead
  target.cacheWrite += usage.cacheWrite
  target.total += usage.total
  target.estimatedCostUSD += usage.estimatedCostUSD
}

export function numeric(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

export function summarizeAgent(
  agent: string,
  sources: number,
  events: TokenEvent[],
  now: Date,
  warnings: string[] = [],
  pricing?: PricingTable,
): AgentUsage {
  const last24Hours = emptyUsage()
  const last7Days = emptyUsage()
  const last30Days = emptyUsage()
  const unpricedModels = new Set<string>()
  const nowMs = now.getTime()
  const latestTimestamp = nowMs + 5 * 60 * 1000

  for (const event of events) {
    if (event.timestamp < nowMs - 30 * DAY_MS || event.timestamp > latestTimestamp) continue
    const estimatedCostUSD = estimateEventCost(event, pricing)
    if (estimatedCostUSD === null) unpricedModels.add(event.model ?? "unknown")
    const usage = { ...event.usage, estimatedCostUSD: estimatedCostUSD ?? 0 }
    addUsage(last30Days, usage)
    if (event.timestamp >= nowMs - 7 * DAY_MS) addUsage(last7Days, usage)
    if (event.timestamp >= nowMs - DAY_MS) addUsage(last24Hours, usage)
  }

  return { agent, sources, last24Hours, last7Days, last30Days, unpricedModels: [...unpricedModels].sort(), warnings }
}

export function preferDuplicate(events: Map<string, TokenEvent>, event: TokenEvent): void {
  const existing = events.get(event.id)
  if (!existing) {
    events.set(event.id, event)
    return
  }

  const preferred = event.isSidechain !== existing.isSidechain
    ? event.isSidechain ? existing : event
    : event.speed === "fast" && existing.speed !== "fast"
      ? event
      : event.recordedCostUSD !== undefined && existing.recordedCostUSD === undefined
        ? event
        : event.usage.total > existing.usage.total
          ? event
          : existing
  events.set(event.id, {
    ...preferred,
    id: event.id,
    timestamp: Math.min(existing.timestamp, event.timestamp),
  })
}
