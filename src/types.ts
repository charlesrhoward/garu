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
  warnings: string[]
}

export interface TokenMetrics {
  last24Hours: TokenUsage
  last7Days: TokenUsage
  agents: AgentUsage[]
}

export interface RepositoryShipping {
  name: string
  mergedPrs: number
}

export interface GitHubMetrics {
  account: string
  last24Hours: number
  last7Days: number
  topRepositories: RepositoryShipping[]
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
