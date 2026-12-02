import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { AgentUsage, CollectorOptions, TokenEvent, TokenUsage } from "../types"
import { splitConfiguredPaths, uniquePaths } from "./files"
import { DAY_MS, numeric, preferDuplicate, summarizeAgent } from "./usage"

interface OpenCodeRow {
  id: string
  time_created: number
  data: string
}

interface OpenCodeTokens {
  total?: number
  input?: number
  output?: number
  reasoning?: number
  cache?: {
    read?: number
    write?: number
  }
}

interface OpenCodeData {
  requestId?: string
  messageId?: string
  role?: string
  tokens?: OpenCodeTokens
  modelID?: string
  providerID?: string
  model?: {
    id?: string
    modelID?: string
    providerID?: string
  }
  cost?: number
  time?: {
    created?: number
  }
}

function normalizeUsage(tokens: OpenCodeTokens): TokenUsage {
  const input = numeric(tokens.input)
  const output = numeric(tokens.output)
  const reasoning = numeric(tokens.reasoning)
  const cacheRead = numeric(tokens.cache?.read)
  const cacheWrite = numeric(tokens.cache?.write)
  const computedTotal = input + output + reasoning + cacheRead + cacheWrite
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    total: numeric(tokens.total) || computedTotal,
    estimatedCostUSD: 0,
  }
}

function readDatabase(path: string, sinceMs: number, warnings: string[], identities: Set<string>): TokenEvent[] {
  const database = new Database(path, { readonly: true })
  const events: TokenEvent[] = []

  try {
    const tables = database.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    const existingTables = new Set(tables.map((table) => table.name))
    if (!["message", "session_message"].some(t => existingTables.has(t))) throw new Error("unsupported schema: no message table")
    let readable = 0
    for (const table of ["message", "session_message"] as const) {
      if (!existingTables.has(table)) continue
      try {
      const roleFilter = table === "message"
        ? "1"
        : "type IN ('assistant', 'compaction')"
      const rows = database.query(`
        SELECT id, time_created, data FROM ${table}
        WHERE ((time_created >= ? AND time_created < 100000000000) OR time_created >= ?) AND ${roleFilter}
      `).all(Math.ceil(sinceMs / 1000), sinceMs) as OpenCodeRow[]

      readable++
      for (const row of rows) {
        try {
          const data = JSON.parse(row.data) as OpenCodeData
          if (!data.tokens || (table === "message" && data.role !== "assistant")) continue
          const provider = data.model?.providerID ?? data.providerID
          if (provider === "claude-agent" && [row.id,data.messageId,data.requestId].some(id => id && identities.has(id))) continue
          const model = data.model?.id ?? data.model?.modelID ?? data.modelID
          const usage = normalizeUsage(data.tokens)
          if (usage.total === 0) continue
          const created = data.time?.created ?? row.time_created
          const timestamp = created < 100_000_000_000 ? created * 1000 : created
          if (timestamp < sinceMs) continue
          events.push({
            id: row.id,
            timestamp,
            usage,
            model: provider && model && !model.startsWith(provider + "/") ? `${provider}/${model}` : model,
            recordedCostUSD: data.cost,
          })
        } catch {
          warnings.push(`OpenCode: skipped invalid row in ${table}`)
          continue
        }
      }
      } catch (error) { warnings.push(`OpenCode: ${table}: ${(error as Error).message}`) }
    }
    if (!readable) throw new Error("no readable message table")
  } finally {
    database.close()
  }

  return events
}

export async function collectOpenCodeUsage(options: CollectorOptions = {}, identities = new Set<string>()): Promise<AgentUsage> {
  const now = options.now ?? new Date()
  const homeDir = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const configured = splitConfiguredPaths(env.STANDUP_OPENCODE_DBS)
  const databases = configured.length > 0
    ? configured
    : [join(homeDir, ".local", "share", "opencode", "opencode.db")]
  const existing = (await uniquePaths(databases)).filter((path) => existsSync(path))
  const events = new Map<string, TokenEvent>()
  const warnings: string[] = []

  let sources = 0
  for (const path of existing) {
    try {
      for (const event of readDatabase(path, now.getTime() - 30 * DAY_MS, warnings, identities)) {
        preferDuplicate(events, event)
      }
      sources++
    } catch (error) {
      warnings.push(`OpenCode: ${(error as Error).message}`)
    }
  }

  return summarizeAgent("OpenCode", sources, [...events.values()], now, warnings, options.pricing)
}
