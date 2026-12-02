import { homedir } from "node:os"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import type { AgentUsage, CollectorOptions, TokenEvent, TokenUsage } from "../types"
import { findRecentFiles, mapConcurrent, readLines, splitConfiguredPaths } from "./files"
import { DAY_MS, numeric, preferDuplicate, summarizeAgent } from "./usage"

interface CacheSplit {
  ephemeral_5m_input_tokens?: number
  ephemeral_1h_input_tokens?: number
}

interface UsageFields {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  cache_creation?: CacheSplit
}

interface ClaudeIteration extends UsageFields {
  type?: string
  model?: string
}

interface ClaudeUsage extends UsageFields {
  speed?: "standard" | "fast"
  iterations?: ClaudeIteration[]
}

interface ClaudeMessage {
  id?: string
  role?: string
  model?: string
  usage?: ClaudeUsage
}

interface ClaudeRow {
  type?: string
  timestamp?: string
  uuid?: string
  sessionId?: string
  session_id?: string
  requestId?: string
  costUSD?: number
  isSidechain?: boolean
  is_sidechain?: boolean
  message?: ClaudeMessage
  data?: {
    message?: {
      timestamp?: string
      requestId?: string
      costUSD?: number
      is_sidechain?: boolean
      message?: ClaudeMessage
    }
  }
}

async function discoverProfiles(homeDir: string): Promise<string[]> {
  try {
    const entries = await readdir(homeDir, { withFileTypes: true })
    const profiles = await Promise.all(
      entries
        .filter((entry) => entry.name.startsWith(".claude"))
        .map(async (entry) => {
          const profile = join(homeDir, entry.name)
          try {
            const projects = await readdir(join(profile, "projects"))
            return projects.length > 0 ? profile : null
          } catch {
            return null
          }
        }),
    )
    return profiles.filter((profile): profile is string => profile !== null)
  } catch {
    return []
  }
}

function messageCacheSplit(iterations: ClaudeIteration[] | undefined): CacheSplit | null {
  const messages = iterations?.filter((iteration) => iteration.type === "message") ?? []
  if (messages.length === 0 || messages.some((iteration) => !iteration.cache_creation)) return null
  return {
    ephemeral_5m_input_tokens: messages.reduce((total, iteration) => total + numeric(iteration.cache_creation?.ephemeral_5m_input_tokens), 0),
    ephemeral_1h_input_tokens: messages.reduce((total, iteration) => total + numeric(iteration.cache_creation?.ephemeral_1h_input_tokens), 0),
  }
}

function normalizeUsage(fields: UsageFields, split = fields.cache_creation): {
  usage: TokenUsage
  cacheWrite1h?: number
  cacheWriteSplit?: boolean
} {
  const input = numeric(fields.input_tokens)
  const output = numeric(fields.output_tokens)
  const cacheRead = numeric(fields.cache_read_input_tokens)
  const cacheWrite = split
    ? numeric(split.ephemeral_5m_input_tokens) + numeric(split.ephemeral_1h_input_tokens)
    : numeric(fields.cache_creation_input_tokens)
  return {
    usage: { input, output, reasoning: 0, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite, estimatedCostUSD: 0 },
    cacheWrite1h: split ? numeric(split.ephemeral_1h_input_tokens) : undefined,
    cacheWriteSplit: split !== undefined && split !== null,
  }
}

function createEvents(
  message: ClaudeMessage,
  timestamp: number,
  requestId: string | undefined,
  sessionId: string,
  fallbackId: string,
  recordedCostUSD?: number,
  isSidechain?: boolean,
): TokenEvent[] {
  const usage = message.usage
  if (!usage) return []
  const split = messageCacheSplit(usage.iterations) ?? usage.cache_creation
  const normalized = normalizeUsage(usage, split)
  const messageId = message.id ?? fallbackId
  const id = requestId
    ? `${messageId}:${requestId}`
    : `${messageId}:${sessionId}:${timestamp}`
  const events: TokenEvent[] = []

  if (normalized.usage.total > 0) {
    events.push({
      id,
      timestamp,
      usage: normalized.usage,
      model: message.model,
      recordedCostUSD,
      cacheWrite1h: normalized.cacheWrite1h,
      cacheWriteSplit: normalized.cacheWriteSplit,
      speed: usage.speed,
      dedupeKey: message.id,
      sessionId,
      isSidechain,
    })
  }

  usage.iterations?.forEach((iteration, index) => {
    if (iteration.type !== "advisor_message") return
    const advisor = normalizeUsage(iteration)
    if (advisor.usage.total === 0) return
    events.push({
      id: `${id}:advisor:${index}`,
      timestamp,
      usage: advisor.usage,
      model: iteration.model,
      cacheWrite1h: advisor.cacheWrite1h,
      cacheWriteSplit: advisor.cacheWriteSplit,
      dedupeKey: `${message.id}:advisor:${index}`,
      sessionId,
      isSidechain,
    })
  })

  return events
}

async function readClaudeFile(path: string): Promise<TokenEvent[]> {
  const events: TokenEvent[] = []
  let lineNumber = 0
  await readLines(path, (line) => {
    lineNumber++
    if (!line.includes('"usage"') || !line.includes('"timestamp"')) return

    try {
      const row = JSON.parse(line) as ClaudeRow
      const sessionId = row.sessionId ?? row.session_id ?? "unknown"
      if (row.message?.usage && (!row.message.role || row.message.role === "assistant") && row.timestamp) {
        const timestamp = Date.parse(row.timestamp)
        if (Number.isFinite(timestamp)) {
          events.push(...createEvents(row.message, timestamp, row.requestId, sessionId, row.uuid ?? `${path}:${lineNumber}`, row.costUSD, row.isSidechain ?? row.is_sidechain))
        }
      }

      const progress = row.data?.message
      if (progress?.message?.usage && progress.timestamp) {
        const timestamp = Date.parse(progress.timestamp)
        if (Number.isFinite(timestamp)) {
          events.push(...createEvents(progress.message, timestamp, progress.requestId, sessionId, `${path}:${lineNumber}:progress`, progress.costUSD, progress.is_sidechain))
        }
      }
    } catch {
      return
    }
  })
  return events
}

function preferClaudeEvent(
  events: Map<string, TokenEvent>,
  routes: Map<string, { id: string; isSidechain: boolean }>,
  event: TokenEvent,
): void {
  if (!event.dedupeKey || !event.sessionId) {
    preferDuplicate(events, event)
    return
  }
  const routeKey = `${event.dedupeKey}:${event.sessionId}`
  const route = routes.get(routeKey)
  const canonicalId = event.isSidechain ? route?.id : route?.isSidechain ? route.id : undefined
  const id = canonicalId ?? event.id
  preferDuplicate(events, { ...event, id })
  if (!route || canonicalId) {
    routes.set(routeKey, { id, isSidechain: route?.isSidechain || Boolean(event.isSidechain) })
  }
}

export async function collectClaudeUsage(options: CollectorOptions = {}): Promise<AgentUsage> {
  const now = options.now ?? new Date()
  const homeDir = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const configured = splitConfiguredPaths(env.STANDUP_CLAUDE_DIRS)
  const profiles = configured.length > 0 ? configured : await discoverProfiles(homeDir)
  const events = new Map<string, TokenEvent>()
  const routes = new Map<string, { id: string; isSidechain: boolean }>()
  const warnings: string[] = []

  await mapConcurrent(profiles, 4, async (profile) => {
    const recent = await findRecentFiles(join(profile, "projects"), now.getTime() - 30 * DAY_MS, ".jsonl")
    warnings.push(...recent.warnings)
    await mapConcurrent(recent.files, 6, async (path) => {
      try {
        for (const event of await readClaudeFile(path)) preferClaudeEvent(events, routes, event)
      } catch (error) {
        warnings.push(`Claude Code: ${(error as Error).message}`)
      }
    })
  })

  return summarizeAgent("Claude Code", profiles.length, [...events.values()], now, warnings, options.pricing)
}
