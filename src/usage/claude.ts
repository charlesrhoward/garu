import { homedir } from "node:os"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import type { AgentUsage, CollectorOptions, TokenEvent, TokenUsage } from "../types"
import { findRecentFiles, mapConcurrent, readLines, splitConfiguredPaths } from "./files"
import { DAY_MS, numeric, preferDuplicate, summarizeAgent } from "./usage"

interface ClaudeUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

interface ClaudeRow {
  type?: string
  timestamp?: string
  uuid?: string
  requestId?: string
  message?: {
    id?: string
    role?: string
    usage?: ClaudeUsage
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

function normalizeUsage(usage: ClaudeUsage): TokenUsage {
  const input = numeric(usage.input_tokens)
  const output = numeric(usage.output_tokens)
  const cacheRead = numeric(usage.cache_read_input_tokens)
  const cacheWrite = numeric(usage.cache_creation_input_tokens)
  return { input, output, reasoning: 0, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite }
}

async function readClaudeFile(path: string): Promise<TokenEvent[]> {
  const events: TokenEvent[] = []
  let lineNumber = 0
  await readLines(path, (line) => {
    lineNumber++
    if (!line.includes('"usage"') || !line.includes('"timestamp"')) return

    try {
      const row = JSON.parse(line) as ClaudeRow
      const message = row.message
      if (!message?.usage || message.role !== "assistant" || !row.timestamp) return
      const timestamp = Date.parse(row.timestamp)
      if (!Number.isFinite(timestamp)) return
      const usage = normalizeUsage(message.usage)
      if (usage.total === 0) return
      events.push({
        id: message.id ?? row.requestId ?? row.uuid ?? `${path}:${lineNumber}`,
        timestamp,
        usage,
      })
    } catch {
      return
    }
  })
  return events
}

export async function collectClaudeUsage(options: CollectorOptions = {}): Promise<AgentUsage> {
  const now = options.now ?? new Date()
  const homeDir = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const configured = splitConfiguredPaths(env.STANDUP_CLAUDE_DIRS)
  const profiles = configured.length > 0 ? configured : await discoverProfiles(homeDir)
  const events = new Map<string, TokenEvent>()
  const warnings: string[] = []

  await mapConcurrent(profiles, 4, async (profile) => {
    const recent = await findRecentFiles(join(profile, "projects"), now.getTime() - 30 * DAY_MS, ".jsonl")
    warnings.push(...recent.warnings)
    await mapConcurrent(recent.files, 6, async (path) => {
      try {
        for (const event of await readClaudeFile(path)) preferDuplicate(events, event)
      } catch (error) {
        warnings.push(`Claude Code: ${(error as Error).message}`)
      }
    })
  })

  return summarizeAgent("Claude Code", profiles.length, [...events.values()], now, warnings)
}
