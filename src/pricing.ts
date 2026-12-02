import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { CollectorOptions, PricingRate, PricingTable, TokenEvent } from "./types"

const PRICING_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json"
const CACHE_TTL_MS = 24 * 60 * 60 * 1000

interface LiteLlmEntry {
  input_cost_per_token?: number
  output_cost_per_token?: number
  cache_read_input_token_cost?: number
  cache_creation_input_token_cost?: number
  cache_creation_input_token_cost_above_1hr?: number
  input_cost_per_token_above_200k_tokens?: number
  output_cost_per_token_above_200k_tokens?: number
  cache_read_input_token_cost_above_200k_tokens?: number
  cache_creation_input_token_cost_above_200k_tokens?: number
  cache_creation_input_token_cost_above_1hr_above_200k_tokens?: number
  provider_specific_entry?: {
    fast?: number
    flex?: number
    ultrafast?: number
  }
}

function normalizeRates(raw: Record<string, LiteLlmEntry>, fetchedAt: string): PricingTable {
  const rates: Record<string, PricingRate> = {}
  const aliases: Record<string, string> = {}

  for (const [model, entry] of Object.entries(raw)) {
    if (typeof entry.input_cost_per_token !== "number" || typeof entry.output_cost_per_token !== "number") continue
    rates[model] = {
      input: entry.input_cost_per_token,
      output: entry.output_cost_per_token,
      cacheRead: entry.cache_read_input_token_cost,
      cacheWrite: entry.cache_creation_input_token_cost,
      cacheWrite1h: entry.cache_creation_input_token_cost_above_1hr,
      longInput: entry.input_cost_per_token_above_200k_tokens,
      longOutput: entry.output_cost_per_token_above_200k_tokens,
      longCacheRead: entry.cache_read_input_token_cost_above_200k_tokens,
      longCacheWrite: entry.cache_creation_input_token_cost_above_200k_tokens,
      longCacheWrite1h: entry.cache_creation_input_token_cost_above_1hr_above_200k_tokens,
      fastMultiplier: entry.provider_specific_entry?.fast,
      flexMultiplier: entry.provider_specific_entry?.flex,
      ultrafastMultiplier: entry.provider_specific_entry?.ultrafast,
    }
    const bare = model.split("/").pop() ?? model
    aliases[bare] = aliases[bare] === undefined ? model : ""
  }

  return { source: "LiteLLM", fetchedAt, rates, aliases }
}

async function readCache(path: string): Promise<PricingTable | null> {
  try {
    const cache = JSON.parse(await readFile(path, "utf8")) as PricingTable
    if (!cache.fetchedAt || !cache.rates || !cache.aliases) return null
    return cache
  } catch {
    return null
  }
}

export async function loadPricing(options: CollectorOptions = {}): Promise<{
  pricing: PricingTable | null
  warnings: string[]
}> {
  const now = options.now ?? new Date()
  const homeDir = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const cachePath = env.STANDUP_PRICING_CACHE ?? join(homeDir, ".cache", "standup", "pricing.json")
  const cached = await readCache(cachePath)
  const fresh = cached && now.getTime() - Date.parse(cached.fetchedAt) < CACHE_TTL_MS
  if (fresh || env.STANDUP_PRICING_OFFLINE === "1") {
    return { pricing: cached, warnings: cached ? [] : ["Pricing: no cached model prices available"] }
  }

  try {
    const response = await fetch(env.STANDUP_PRICING_URL ?? PRICING_URL, {
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const raw = await response.json() as Record<string, LiteLlmEntry>
    const pricing = normalizeRates(raw, now.toISOString())
    await mkdir(dirname(cachePath), { recursive: true })
    const temporary = `${cachePath}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(pricing))
    await rename(temporary, cachePath)
    return { pricing, warnings: [] }
  } catch (error) {
    return {
      pricing: cached,
      warnings: [`Pricing: ${(error as Error).message}${cached ? "; using cached prices" : ""}`],
    }
  }
}

const CODEX_SPEED_MULTIPLIERS: Record<string, Pick<PricingRate, "fastMultiplier" | "flexMultiplier" | "ultrafastMultiplier">> = {
  "gpt-6-astra": { fastMultiplier: 2, flexMultiplier: 0.5, ultrafastMultiplier: 6 },
  "gpt-6-sol": { fastMultiplier: 2, flexMultiplier: 0.5 },
  "gpt-6-luna": { fastMultiplier: 2, flexMultiplier: 0.5 },
  "gpt-6.1-sol": { fastMultiplier: 2, flexMultiplier: 0.5, ultrafastMultiplier: 6 },
  "gpt-6.1-terra": { fastMultiplier: 2, flexMultiplier: 0.5 },
  "gpt-5.6-sol": { fastMultiplier: 2, flexMultiplier: 0.5 },
  "gpt-5.6-terra": { fastMultiplier: 2, flexMultiplier: 0.5 },
  "gpt-5.6-luna": { fastMultiplier: 2, flexMultiplier: 0.5 },
  "gpt-5.5": { fastMultiplier: 2.5, flexMultiplier: 0.5 },
  "gpt-5.4": { fastMultiplier: 2, flexMultiplier: 0.5 },
  "gpt-5.3-codex": { fastMultiplier: 2 },
}

function findRate(table: PricingTable, model: string): PricingRate | null {
  const bare = model.split("/").pop() ?? model
  const direct = table.rates[model] ?? table.rates[bare]
  const alias = table.aliases[model] ?? table.aliases[bare]
  const rate = direct ?? (alias ? table.rates[alias] : undefined)
  if (!rate) return null
  const speed = CODEX_SPEED_MULTIPLIERS[bare]
  return speed ? {
    ...rate,
    fastMultiplier: rate.fastMultiplier ?? speed.fastMultiplier,
    flexMultiplier: rate.flexMultiplier ?? speed.flexMultiplier,
    ultrafastMultiplier: rate.ultrafastMultiplier ?? speed.ultrafastMultiplier,
  } : rate
}

function tieredCost(tokens: number, base: number, above: number | undefined): number {
  if (above === undefined || tokens <= 200_000) return tokens * base
  return 200_000 * base + (tokens - 200_000) * above
}

export function estimateEventCost(event: TokenEvent, pricing: PricingTable | undefined): number | null {
  if (event.recordedCostUSD !== undefined && event.recordedCostUSD > 0) return event.recordedCostUSD
  if (!pricing || !event.model || event.usage.total === 0) return null
  const rate = findRate(pricing, event.model)
  if (!rate) return null

  const usage = event.usage
  const output = usage.output + usage.reasoning
  const cacheWrite1h = event.cacheWriteSplit ? event.cacheWrite1h ?? 0 : 0
  const cacheWrite5m = event.cacheWriteSplit ? Math.max(0, usage.cacheWrite - cacheWrite1h) : usage.cacheWrite
  const cacheReadRate = rate.cacheRead ?? rate.input
  const cacheWriteRate = rate.cacheWrite ?? rate.input
  const cacheWrite1hRate = rate.cacheWrite1h ?? cacheWriteRate
  const bareModel = event.model.split("/").pop() ?? event.model
  const wholeRequest = /^(claude|gemini|grok)/.test(bareModel)
  const contextTokens = usage.input + usage.cacheRead + usage.cacheWrite
  const hasLongRates = rate.longInput !== undefined || rate.longOutput !== undefined ||
    rate.longCacheRead !== undefined || rate.longCacheWrite !== undefined
  let cost: number

  if (wholeRequest && hasLongRates && contextTokens > 200_000) {
    cost = usage.input * (rate.longInput ?? rate.input) +
      output * (rate.longOutput ?? rate.output) +
      usage.cacheRead * (rate.longCacheRead ?? cacheReadRate) +
      cacheWrite5m * (rate.longCacheWrite ?? cacheWriteRate) +
      cacheWrite1h * (rate.longCacheWrite1h ?? rate.longCacheWrite ?? cacheWrite1hRate)
  } else {
    cost = tieredCost(usage.input, rate.input, rate.longInput) +
      tieredCost(output, rate.output, rate.longOutput) +
      tieredCost(usage.cacheRead, cacheReadRate, rate.longCacheRead) +
      tieredCost(cacheWrite5m, cacheWriteRate, rate.longCacheWrite) +
      tieredCost(cacheWrite1h, cacheWrite1hRate, rate.longCacheWrite1h ?? rate.longCacheWrite)
  }

  const multiplier = event.speed === "fast"
    ? rate.fastMultiplier ?? 1
    : event.speed === "flex"
      ? rate.flexMultiplier ?? 1
      : event.speed === "ultrafast"
        ? rate.ultrafastMultiplier ?? 1
        : 1
  return cost * multiplier
}
