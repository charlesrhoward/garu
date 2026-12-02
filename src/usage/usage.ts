import { estimateEventCost } from "../pricing"
import type { AgentUsage, PricingTable, TokenEvent, TokenUsage } from "../types"

export const DAY_MS = 24 * 60 * 60 * 1000

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, estimatedCostUSD: 0, unpricedModels: [], pricedEvents: 0 }
}

export function addUsage(target: TokenUsage, usage: TokenUsage): void {
  if (usage.unpricedModels?.length) target.unpricedModels = [...new Set([...(target.unpricedModels ?? []), ...usage.unpricedModels])].sort()
  target.pricedEvents = (target.pricedEvents ?? 0) + (usage.pricedEvents ?? 0)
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
    const usage = { ...event.usage, pricedEvents: estimatedCostUSD === null ? 0 : 1, estimatedCostUSD: estimatedCostUSD ?? 0, unpricedModels: estimatedCostUSD === null ? [event.model ?? "unknown"] : [] }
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

  const rank = (e: TokenEvent) => [e.usage.total,
    e.usage.input + e.usage.output + e.usage.reasoning + e.usage.cacheRead + e.usage.cacheWrite,
    Number(!e.isSidechain), e.timestamp]
  const a = rank(event), b = rank(existing)
  const difference = a.findIndex((v,i) => v !== b[i])
  const preferred = difference >= 0 && a[difference]! > b[difference]! ? event : existing
  const other = preferred === event ? existing : event
  events.set(event.id, {
    ...preferred,
    requestId: preferred.requestId ?? other.requestId,
    model: preferred.model ?? other.model,
    speed: preferred.speed && preferred.speed !== "standard" ? preferred.speed : other.speed ?? preferred.speed,
    recordedCostUSD: preferred.recordedCostUSD ?? other.recordedCostUSD,
    timestamp: Math.min(existing.timestamp, event.timestamp),
  })
}
