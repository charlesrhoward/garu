import type { TokenUsage } from "./types"

const compact = new Intl.NumberFormat("en-US", {
  notation: "compact",
  maximumFractionDigits: 1,
})

const integer = new Intl.NumberFormat("en-US")

export function formatTokens(value: number): string {
  return compact.format(value).toLowerCase()
}

export function formatInteger(value: number): string {
  return integer.format(value)
}

export function formatCurrency(value: number): string {
  if (value >= 1000) return `$${integer.format(Math.round(value))}`
  if (value >= 100) return `$${value.toFixed(0)}`
  if (value >= 10) return `$${value.toFixed(1)}`
  return `$${value.toFixed(2)}`
}

export function formatLocalTime(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  })
}

export function cachedShare(usage: TokenUsage): number {
  return usage.total === 0 ? 0 : Math.round(((usage.cacheRead + usage.cacheWrite) / usage.total) * 100)
}

export function truncate(value: string, width: number): string {
  if (value.length <= width) return value
  return `${value.slice(0, Math.max(1, width - 1))}…`
}

export function padEnd(value: string, width: number): string {
  return truncate(value, width).padEnd(width)
}

export function padStart(value: string, width: number): string {
  return value.padStart(width)
}
