import { homedir } from "node:os"
import { join } from "node:path"
import type { AgentUsage, CollectorOptions, TokenEvent, TokenUsage } from "../types"
import { findRecentFiles, mapConcurrent, readLines, splitConfiguredPaths } from "./files"
import { DAY_MS, emptyUsage, numeric, preferDuplicate, summarizeAgent } from "./usage"

interface CodexTokenUsage {
  input_tokens?: number
  cached_input_tokens?: number
  cache_write_input_tokens?: number
  cache_creation_tokens?: number
  output_tokens?: number
  reasoning_output_tokens?: number
  total_tokens?: number
}

interface CodexRow {
  timestamp?: string
  ordinal?: number
  type?: string
  model?: string
  response_id?: string
  usage?: CodexTokenUsage
  payload?: {
    type?: string
    model?: string
    model_name?: string
    response_id?: string
    compaction_response_id?: string
    usage?: CodexTokenUsage
    thread_token_usage?: CodexTokenUsage
    thread_settings?: {
      model?: string
      service_tier?: string
    }
    info?: {
      model?: string
      model_name?: string
      total_token_usage?: CodexTokenUsage
      last_token_usage?: CodexTokenUsage
      last_usage_includes_reasoning?: boolean
    }
  }
}

function normalizeUsage(raw: CodexTokenUsage, includesReasoning: boolean): TokenUsage {
  const inputWithCache = numeric(raw.input_tokens)
  const cacheRead = numeric(raw.cached_input_tokens)
  const input = Math.max(0, inputWithCache - cacheRead)
  const output = numeric(raw.output_tokens)
  const reasoning = includesReasoning ? 0 : numeric(raw.reasoning_output_tokens)
  const cacheWrite = numeric(raw.cache_write_input_tokens ?? raw.cache_creation_tokens)
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total: input + output + reasoning + cacheRead + cacheWrite,
    estimatedCostUSD: 0,
  }
}

function subtractUsage(current: TokenUsage, previous: TokenUsage): TokenUsage | null {
  const keys = ["input", "output", "reasoning", "cacheRead", "cacheWrite", "total"] as const
  if (keys.some((key) => current[key] < previous[key])) return null
  const delta = emptyUsage()
  for (const key of keys) delta[key] = current[key] - previous[key]
  return delta
}

function sameUsage(left: TokenUsage, right: TokenUsage): boolean {
  return left.total === right.total &&
    left.input === right.input &&
    left.output === right.output &&
    left.cacheRead === right.cacheRead &&
    left.cacheWrite === right.cacheWrite
}

function sameRawUsage(left: CodexTokenUsage, right: CodexTokenUsage): boolean {
  return (left.input_tokens ?? 0) === (right.input_tokens ?? 0) &&
    (left.cached_input_tokens ?? 0) === (right.cached_input_tokens ?? 0) &&
    (left.cache_write_input_tokens ?? left.cache_creation_tokens ?? 0) === (right.cache_write_input_tokens ?? right.cache_creation_tokens ?? 0) &&
    (left.output_tokens ?? 0) === (right.output_tokens ?? 0) &&
    (left.reasoning_output_tokens ?? 0) === (right.reasoning_output_tokens ?? 0) &&
    (left.total_tokens ?? 0) === (right.total_tokens ?? 0)
}

function eventId(timestamp: number, usage: TokenUsage, responseId?: string): string {
  if (responseId) return `response:${responseId}`
  return [timestamp, usage.input, usage.output, usage.reasoning, usage.cacheRead, usage.cacheWrite].join(":")
}

function serviceTier(value: string | undefined): TokenEvent["speed"] {
  if (value === "fast" || value === "priority") return "fast"
  if (value === "flex") return "flex"
  if (value === "ultrafast") return "ultrafast"
  return "standard"
}

async function readCodexFile(path: string, sinceMs: number): Promise<TokenEvent[]> {
  const events: TokenEvent[] = []
  const pending = new Map<string, { event: TokenEvent; rawUsage: CodexTokenUsage; threadRawUsage?: CodexTokenUsage }>()
  const emitted = new Map<string, CodexTokenUsage>()
  const compactedResponseIds = new Set<string>()
  let latestResponseId: string | undefined
  let previous: TokenUsage | null = null
  let currentModel: string | undefined
  let currentSpeed: TokenEvent["speed"] = "standard"

  const emitPending = (responseId: string) => {
    const record = pending.get(responseId)
    if (!record || emitted.has(responseId)) return
    if (record.event.timestamp >= sinceMs) events.push(record.event)
    emitted.set(responseId, record.rawUsage)
    pending.delete(responseId)
  }

  await readLines(path, (line) => {
    if (!line.includes('"usage"') && !line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"thread_settings_applied"') && !line.includes('"compacted"')) return
    try {
      const row = JSON.parse(line) as CodexRow
      const payload = row.payload
      if (row.type === "turn_context") {
        currentModel = payload?.model ?? payload?.model_name ?? currentModel
        return
      }
      if (payload?.type === "thread_settings_applied") {
        currentModel = payload.thread_settings?.model ?? currentModel
        currentSpeed = serviceTier(payload.thread_settings?.service_tier)
        return
      }
      if (row.type === "compacted") {
        if (payload?.compaction_response_id) {
          compactedResponseIds.add(payload.compaction_response_id)
          emitPending(payload.compaction_response_id)
        }
        return
      }

      const timestamp = row.timestamp ? Date.parse(row.timestamp) : Number.NaN
      if (!Number.isFinite(timestamp)) return
      const model = payload?.model ?? payload?.model_name ?? payload?.info?.model ?? payload?.info?.model_name ?? row.model ?? currentModel
      const directUsage = row.usage ?? (row.type === "token_usage_record" ? payload?.usage : undefined)
      if (directUsage) {
        const responseId = row.response_id ?? payload?.response_id
        const usage = normalizeUsage(directUsage, true)
        if (responseId && usage.total > 0 && !emitted.has(responseId)) {
          latestResponseId = responseId
          if (compactedResponseIds.has(responseId)) {
            if (timestamp >= sinceMs) {
              events.push({ id: eventId(timestamp, usage, responseId), timestamp, usage, model, speed: currentSpeed })
            }
            emitted.set(responseId, directUsage)
          } else if (!pending.has(responseId)) {
            pending.set(responseId, {
              event: { id: eventId(timestamp, usage, responseId), timestamp, usage, model, speed: currentSpeed },
              rawUsage: directUsage,
              threadRawUsage: payload?.thread_token_usage,
            })
          }
        }
        return
      }

      if (row.type !== "event_msg" || payload?.type !== "token_count") return
      const info = payload.info
      if (!info?.last_token_usage || !info.total_token_usage) return
      const includesReasoning = info.last_usage_includes_reasoning !== false
      const current = normalizeUsage(info.total_token_usage, includesReasoning)
      const last = normalizeUsage(info.last_token_usage, includesReasoning)
      let usage = last

      if (previous) {
        if (sameUsage(current, previous)) return
        usage = subtractUsage(current, previous) ?? last
      }
      previous = current

      let responseId = payload.response_id
      if (latestResponseId) {
        const record = pending.get(latestResponseId)
        if (record && (sameRawUsage(record.rawUsage, info.last_token_usage) || (record.threadRawUsage && sameRawUsage(record.threadRawUsage, info.total_token_usage)))) {
          responseId = latestResponseId
          emitted.set(latestResponseId, record.rawUsage)
          pending.delete(latestResponseId)
        } else if (emitted.has(latestResponseId) && sameRawUsage(emitted.get(latestResponseId)!, info.last_token_usage)) {
          latestResponseId = undefined
          return
        }
        latestResponseId = undefined
      }

      if (timestamp < sinceMs || usage.total === 0) return
      events.push({
        id: eventId(timestamp, usage, responseId),
        timestamp,
        usage,
        model,
        speed: currentSpeed,
      })
    } catch {
      return
    }
  })
  return events
}

export async function collectCodexUsage(options: CollectorOptions = {}): Promise<AgentUsage> {
  const now = options.now ?? new Date()
  const homeDir = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const configured = splitConfiguredPaths(env.STANDUP_CODEX_DIRS)
  const profiles = configured.length > 0 ? configured : [join(homeDir, ".codex")]
  const sinceMs = now.getTime() - 30 * DAY_MS
  const events = new Map<string, TokenEvent>()
  const warnings: string[] = []
  let sources = 0

  await mapConcurrent(profiles, 3, async (profile) => {
    const roots = [join(profile, "sessions"), join(profile, "archived_sessions")]
    const recent = await Promise.all(roots.map((root) => findRecentFiles(root, sinceMs, ".jsonl")))
    const files = recent.flatMap((result) => result.files)
    if (files.length > 0) sources++
    warnings.push(...recent.flatMap((result) => result.warnings))
    await mapConcurrent(files, 4, async (path) => {
      try {
        for (const event of await readCodexFile(path, sinceMs)) preferDuplicate(events, event)
      } catch (error) {
        warnings.push(`Codex: ${(error as Error).message}`)
      }
    })
  })

  return summarizeAgent("Codex", sources, [...events.values()], now, warnings, options.pricing)
}
