export const PERIODS = [
  { key: "last24Hours", label: "24 hours", days: 1 },
  { key: "last7Days", label: "7 days", days: 7 },
  { key: "last30Days", label: "30 days", days: 30 },
] as const

export type PeriodKey = typeof PERIODS[number]["key"]

export interface TokenUsage {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  total: number
  pricedEvents?: number
  unpricedModels?: string[]
  estimatedCostUSD: number
}

export interface PricingRate {
  variants?: Record<string, number>
  thresholds?: number[]
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  cacheWrite1h?: number
  longInput?: number
  longOutput?: number
  longCacheRead?: number
  longCacheWrite?: number
  longCacheWrite1h?: number
  fastMultiplier?: number
  flexMultiplier?: number
  ultrafastMultiplier?: number
}

export interface PricingTable {
  source: string
  fetchedAt: string
  rates: Record<string, PricingRate>
  aliases: Record<string, string>
}

export interface TokenEvent {
  id: string
  timestamp: number
  usage: TokenUsage
  model?: string
  recordedCostUSD?: number
  cacheWrite1h?: number
  cacheWriteSplit?: boolean
  speed?: "standard" | "fast" | "flex" | "ultrafast"
  requestId?: string
  dedupeKey?: string
  sessionId?: string
  isSidechain?: boolean
}

export interface AgentUsage {
  agent: string
  sources: number
  last24Hours: TokenUsage
  last7Days: TokenUsage
  last30Days: TokenUsage
  unpricedModels: string[]
  warnings: string[]
}

export interface TokenMetrics {
  last24Hours: TokenUsage
  last7Days: TokenUsage
  last30Days: TokenUsage
  agents: AgentUsage[]
  pricingSource: string | null
  unpricedModels: string[]
  warnings: string[]
}

export interface RepositoryShipping {
  name: string
  mergedPrs: number
}

export interface ShippingWindow {
  mergedPrs: number
  topRepositories: RepositoryShipping[]
}

export interface GitHubMetrics {
  account: string
  last24Hours: ShippingWindow
  last7Days: ShippingWindow
  last30Days: ShippingWindow
  truncated: boolean
  source: "rest" | "graphql"
}

export interface StandupData {
  generatedAt: string
  windowStart: string
  github: GitHubMetrics | null
  tokens: TokenMetrics
  warnings: string[]
}

export interface CollectorOptions {
  signal?: AbortSignal
  now?: Date
  homeDir?: string
  env?: Record<string, string | undefined>
  pricing?: PricingTable
}
