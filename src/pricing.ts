import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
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
    if (!entry || typeof entry.input_cost_per_token !== "number" || typeof entry.output_cost_per_token !== "number") continue
    const variants = Object.fromEntries(Object.entries(entry).filter(([key, value]) =>
      /(?:per_token|input_token_cost).*_(?:priority|flex|ultrafast|tokens)$/.test(key) && typeof value === "number")) as Record<string, number>
    const thresholds = [...new Set(Object.keys(variants).flatMap(k => {
      const match = /_above_(\d+)(k?)_tokens/.exec(k)
      return match ? [Number(match[1]) * (match[2] ? 1000 : 1)] : []
    }))].sort((a,b) => a-b)
    rates[model] = {
      variants, thresholds,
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
    if (!cache.fetchedAt || !cache.rates || !Object.keys(cache.rates).length || !cache.aliases) return null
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
  const age = cached ? now.getTime() - Date.parse(cached.fetchedAt) : NaN
  const fresh = age >= 0 && age < CACHE_TTL_MS
  if (fresh || env.STANDUP_PRICING_OFFLINE === "1") {
    return { pricing: cached, warnings: cached ? age < 0 ? ["Pricing: cached prices have a future timestamp (offline)"] : [] : ["Pricing: no cached model prices available"] }
  }

  try {
    const response = await fetch(env.STANDUP_PRICING_URL ?? PRICING_URL, {
      signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(options.signal ? [options.signal] : [])]),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const raw = await response.json() as Record<string, LiteLlmEntry>
    const pricing = normalizeRates(raw, now.toISOString())
    if (!Object.keys(pricing.rates).length) throw new Error("no usable model prices")
    const temporary = `${cachePath}.${randomUUID()}.tmp`
    try {
      await mkdir(dirname(cachePath), { recursive: true })
      await writeFile(temporary, JSON.stringify(pricing))
      await rename(temporary, cachePath)
    } catch (error) {
      return { pricing, warnings: [`Pricing: could not save cache: ${(error as Error).message}`] }
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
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

export function estimateEventCost(event: TokenEvent, pricing: PricingTable | undefined): number | null {
  if (typeof event.recordedCostUSD === "number" && event.recordedCostUSD >= 0) return event.recordedCostUSD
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
  const context = usage.input + usage.cacheRead + usage.cacheWrite
  if (context + output !== usage.total) return null
  if (event.speed && !["standard", "fast", "flex", "ultrafast"].includes(event.speed)) return null
  const tier = event.speed === "fast" ? "priority" : event.speed
  const multiplier = event.speed === "fast" ? rate.fastMultiplier : event.speed === "flex" ? rate.flexMultiplier : event.speed === "ultrafast" ? rate.ultrafastMultiplier : 1
  const threshold = (rate.thresholds?.length ? rate.thresholds : [200000]).filter(n => context > n).at(-1)
  const suffix = threshold ? `_above_${threshold % 1000 === 0 ? threshold / 1000 + "k" : threshold}_tokens` : ""
  const price = (field: string, base: number, legacy?: number) => {
    const variants = rate.variants ?? {}
    const standard = (suffix ? variants[field + suffix] ?? (threshold === 200000 ? legacy : undefined) : undefined) ?? base
    if (!tier || tier === "standard") return standard
    const explicit = variants[field + "_" + tier]
    return (suffix ? variants[field + suffix + "_" + tier] : explicit) ??
      explicit ?? standard * (multiplier ?? 1)
  }
  return usage.input * price("input_cost_per_token", rate.input, rate.longInput) +
    output * price("output_cost_per_token", rate.output, rate.longOutput) +
    usage.cacheRead * price("cache_read_input_token_cost", cacheReadRate, rate.longCacheRead) +
    cacheWrite5m * price("cache_creation_input_token_cost", cacheWriteRate, rate.longCacheWrite) +
    cacheWrite1h * price("cache_creation_input_token_cost_above_1hr", cacheWrite1hRate, rate.longCacheWrite1h ?? rate.longCacheWrite)
}
