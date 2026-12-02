#!/usr/bin/env bun

import { collectStandupData } from "./data"

const VERSION = "0.1.0"
const HELP = `standup ${VERSION}

Shipping and coding-agent usage in your terminal.

USAGE
  standup              Open the terminal dashboard
  standup --json       Print metrics as JSON
  standup --help       Show this help
  standup --version    Show the version

DASHBOARD KEYS
  Tab / left / right   Switch between 24 hours, 7 days, and 30 days
  1 / 2 / 3            Select a time period directly
  r                    Refresh metrics immediately
  q / Ctrl+C           Quit

  Metrics refresh automatically every 5 minutes without hiding the dashboard.

DATA
  Merged PRs authored by the active GitHub CLI account (@me).
  Tokens from Claude Code, Codex, and OpenCode local logs. Cached tokens
  are included. Repeated Claude messages and Codex snapshots are deduplicated.
  Estimated USD costs use recorded costs when present and LiteLLM model prices
  otherwise. JSON includes estimatedCostUSD and unpricedModels for every window.
  Set STANDUP_PRICING_OFFLINE=1 to use only cached prices.

LOCAL SOURCE OVERRIDES (colon-separated)
  STANDUP_CLAUDE_DIRS   Claude profile directories; default: ~/.claude*
  STANDUP_CODEX_DIRS    Codex profile directories; default: ~/.codex
  STANDUP_OPENCODE_DBS  OpenCode database paths
`

async function main() {
  const args = new Set(process.argv.slice(2))
  if (args.has("--help") || args.has("-h")) {
    console.log(HELP)
    return
  }
  if (args.has("--version") || args.has("-v")) {
    console.log(VERSION)
    return
  }
  if (args.has("--json")) {
    const data = await collectStandupData()
    console.log(JSON.stringify(data, null, 2))
    return
  }
  if (args.size > 0) {
    console.error(`Unknown option: ${[...args].join(", ")}\n\n${HELP}`)
    process.exitCode = 1
    return
  }

  const { runDashboard } = await import("./dashboard")
  await runDashboard()
}

try {
  await main()
} catch (error) {
  console.error(`standup: ${(error as Error).message}`)
  process.exitCode = 1
}
