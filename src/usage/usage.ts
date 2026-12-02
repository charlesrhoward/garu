import type { AgentUsage, TokenEvent, TokenUsage } from "../types"

export const DAY_MS = 24 * 60 * 60 * 1000

export function emptyUsage(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}

export function addUsage(target: TokenUsage, usage: TokenUsage): void {
  target.input += usage.input
  target.output += usage.output
  target.reasoning += usage.reasoning
  target.cacheRead += usage.cacheRead
  target.cacheWrite += usage.cacheWrite
  target.total += usage.total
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
): AgentUsage {
  const last24Hours = emptyUsage()
  const last7Days = emptyUsage()
  const last30Days = emptyUsage()
  const nowMs = now.getTime()
  const latestTimestamp = nowMs + 5 * 60 * 1000

  for (const event of events) {
    if (event.timestamp < nowMs - 30 * DAY_MS || event.timestamp > latestTimestamp) continue
    addUsage(last30Days, event.usage)
    if (event.timestamp >= nowMs - 7 * DAY_MS) addUsage(last7Days, event.usage)
    if (event.timestamp >= nowMs - DAY_MS) addUsage(last24Hours, event.usage)
  }

  return { agent, sources, last24Hours, last7Days, last30Days, warnings }
}

export function preferDuplicate(events: Map<string, TokenEvent>, event: TokenEvent): void {
  const existing = events.get(event.id)
  if (!existing) {
    events.set(event.id, event)
    return
  }

  events.set(event.id, {
    id: event.id,
    timestamp: Math.min(existing.timestamp, event.timestamp),
    usage: event.usage.total > existing.usage.total ? event.usage : existing.usage,
  })
}
