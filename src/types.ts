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
}

export interface TokenEvent {
  id: string
  timestamp: number
  usage: TokenUsage
}

export interface AgentUsage {
  agent: string
  sources: number
  last24Hours: TokenUsage
  last7Days: TokenUsage
  last30Days: TokenUsage
  warnings: string[]
}

export interface TokenMetrics {
  last24Hours: TokenUsage
  last7Days: TokenUsage
  last30Days: TokenUsage
  agents: AgentUsage[]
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
}

export interface StandupData {
  generatedAt: string
  windowStart: string
  github: GitHubMetrics | null
  tokens: TokenMetrics
  warnings: string[]
}

export interface CollectorOptions {
  now?: Date
  homeDir?: string
  env?: Record<string, string | undefined>
}
