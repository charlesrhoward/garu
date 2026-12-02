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

LOCAL SOURCE OVERRIDES (platform path separator)
  STANDUP_CLAUDE_DIRS   Claude profile directories; default: CLAUDE_CONFIG_DIR or ~/.claude*
  STANDUP_CODEX_DIRS    Codex profile directories; default: CODEX_HOME or ~/.codex
  STANDUP_OPENCODE_DBS  OpenCode database paths
`

async function main() {
  const args = new Set(process.argv.slice(2))
  for (const arg of args) if (!["--json","--help","-h","--version","-v"].includes(arg)) throw new Error(`Unknown option: ${arg}\n\n${HELP}`)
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
  const { runDashboard } = await import("./dashboard")
  await runDashboard()
}

try {
  await main()
} catch (error) {
  console.error(`standup: ${(error as Error).message}`)
  process.exitCode = 1
}
