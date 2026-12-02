import { homedir } from "node:os"
import { basename, join } from "node:path"
import type { AgentUsage, CollectorOptions, TokenEvent, TokenUsage } from "../types"
import { findRecentFiles, mapConcurrent, readLines, splitConfiguredPaths } from "./files"
import { DAY_MS, emptyUsage, numeric, preferDuplicate, summarizeAgent } from "./usage"

interface CodexTokenUsage {
  input_tokens?: number
  cached_input_tokens?: number
  cache_write_input_tokens?: number
  output_tokens?: number
  reasoning_output_tokens?: number
}

interface CodexRow {
  timestamp?: string
  ordinal?: number
  type?: string
  payload?: {
    type?: string
    info?: {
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
  const cacheWrite = numeric(raw.cache_write_input_tokens)
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total: input + output + reasoning + cacheRead + cacheWrite,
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

async function readCodexFile(path: string, sinceMs: number): Promise<TokenEvent[]> {
  const events: TokenEvent[] = []
  let previous: TokenUsage | null = null
  const session = basename(path, ".jsonl")

  await readLines(path, (line) => {
    if (!line.includes('"token_count"')) return
    try {
      const row = JSON.parse(line) as CodexRow
      if (row.type !== "event_msg" || row.payload?.type !== "token_count" || !row.timestamp) return
      const info = row.payload.info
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

      const timestamp = Date.parse(row.timestamp)
      if (!Number.isFinite(timestamp) || timestamp < sinceMs || usage.total === 0) return
      events.push({ id: `${session}:${row.ordinal ?? row.timestamp}`, timestamp, usage })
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

  return summarizeAgent("Codex", sources, [...events.values()], now, warnings)
}
