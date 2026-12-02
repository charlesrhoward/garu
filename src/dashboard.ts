import {
  BoxRenderable,
  TextRenderable,
  createCliRenderer,
  type BoxOptions,
  type CliRenderer,
  type TextOptions,
} from "@opentui/core"
import { collectStandupData } from "./data"
import { cachedShare, formatInteger, formatLocalTime, formatTokens, padEnd, padStart, truncate } from "./format"
import type { StandupData, TokenUsage } from "./types"

const colors = {
  background: "#030703",
  panel: "#071207",
  border: "#2d8a45",
  text: "#c8ffc8",
  muted: "#6da872",
  cyan: "#00e5ff",
  green: "#39ff6a",
  magenta: "#ff5fd2",
  yellow: "#ffe66d",
  orange: "#ff9f1c",
}

function activityBar(value: number, maximum: number, width: number): string {
  const filled = value > 0 ? Math.max(1, Math.round((value / Math.max(maximum, 1)) * width)) : 0
  return `${"█".repeat(filled)}${"░".repeat(width - filled)}`
}

export async function runDashboard(): Promise<void> {
  const renderer = await createCliRenderer({
    exitOnCtrlC: true,
    backgroundColor: colors.background,
  })
  const box = (options: BoxOptions = {}) => new BoxRenderable(renderer, options)
  const text = (content: string, fg = colors.text, options: TextOptions = {}) =>
    new TextRenderable(renderer, { ...options, content, fg })

  const main = box({
    width: "100%",
    height: "100%",
    padding: 1,
    gap: 1,
    flexDirection: "column",
    backgroundColor: colors.background,
  })
  renderer.root.add(main)

  const header = box({ height: 3, flexDirection: "row", justifyContent: "space-between" })
  const branding = box({ flexDirection: "column" })
  branding.add(text("★ S T A N D U P ★", colors.green))
  branding.add(text("SHIP HAPPENS // RETRO DEV TELEMETRY", colors.yellow))
  header.add(branding)
  const accountText = text("● SCANNING…", colors.cyan, { alignSelf: "center" })
  header.add(accountText)
  main.add(header)

  const summary = box({ height: 5, flexDirection: "row", gap: 1 })
  main.add(summary)
  const createCard = (label: string, hint: string, color: string) => {
    const card = box({
      flexGrow: 1,
      paddingX: 1,
      flexDirection: "column",
      backgroundColor: colors.panel,
      border: true,
      borderStyle: "double",
      borderColor: color,
    })
    card.add(text(label, color))
    const value = text("??", colors.text)
    card.add(value)
    card.add(text(hint, colors.muted))
    summary.add(card)
    return value
  }
  const prs24 = createCard("PRS // 24H", ">>> MERGED", colors.green)
  const prs7d = createCard("PRS // 7D", ">>> MERGED", colors.green)
  const tokens24 = createCard("TOKENS // 24H", "CACHE ON!", colors.cyan)
  const tokens7d = createCard("TOKENS // 7D", "CACHE ON!", colors.magenta)

  const content = box({ flexGrow: 1, minHeight: 14, flexDirection: "row", gap: 1 })
  main.add(content)

  const repositoryPanel = box({
    width: "52%",
    paddingX: 1,
    flexDirection: "column",
    backgroundColor: colors.panel,
    border: true,
    borderStyle: "double",
    borderColor: colors.green,
    title: " SHIPPING LEADERBOARD // 7D ",
    titleColor: colors.yellow,
  })
  const repositoryHeader = text("", colors.yellow)
  repositoryPanel.add(repositoryHeader)
  const repositoryLines = Array.from({ length: 10 }, () => text("", colors.text))
  repositoryLines.forEach((line) => repositoryPanel.add(line))
  content.add(repositoryPanel)

  const agentPanel = box({
    flexGrow: 1,
    paddingX: 1,
    flexDirection: "column",
    backgroundColor: colors.panel,
    border: true,
    borderStyle: "double",
    borderColor: colors.magenta,
    title: " AGENT TOKEN-O-METER ",
    titleColor: colors.cyan,
  })
  const agentHeader = text("", colors.yellow)
  agentPanel.add(agentHeader)
  const agentLines = Array.from({ length: 3 }, () => text("", colors.text))
  const agentPowerLines = Array.from({ length: 3 }, () => text("", colors.muted))
  agentLines.forEach((line, index) => {
    agentPanel.add(line)
    agentPanel.add(agentPowerLines[index]!)
  })
  const divider = text("════════════════════════════════════════", colors.border)
  agentPanel.add(divider)
  const agentTotal = text("", colors.yellow)
  agentPanel.add(agentTotal)
  const cacheText = text("", colors.cyan)
  agentPanel.add(cacheText)
  const sourceText = text("", colors.muted)
  agentPanel.add(sourceText)
  content.add(agentPanel)

  const footer = box({ height: 2, flexDirection: "row", justifyContent: "space-between" })
  footer.add(text("[R] RE-SCAN   [Q] POWER OFF", colors.yellow))
  const statusText = text("INSERT COIN…", colors.magenta)
  footer.add(statusText)
  main.add(footer)

  const usageText = (usage: TokenUsage) => formatTokens(usage.total)
  const update = (data: StandupData) => {
    prs24.content = data.github ? `» ${formatInteger(data.github.last24Hours)}` : "» —"
    prs7d.content = data.github ? `» ${formatInteger(data.github.last7Days)}` : "» —"
    tokens24.content = `» ${usageText(data.tokens.last24Hours)}`
    tokens7d.content = `» ${usageText(data.tokens.last7Days)}`
    accountText.content = data.github
      ? `● @${data.github.account} // ${formatLocalTime(data.generatedAt).toUpperCase()}`
      : "!! GITHUB OFFLINE // LOCAL MODE"

    const repositoryWidth = Math.max(8, Math.min(36, Math.floor(renderer.terminalWidth * 0.52) - 23))
    repositoryHeader.content = `#  ${padEnd("REPOSITORY", repositoryWidth)}  PRS  ACTIVITY`
    const maximumMerged = data.github?.topRepositories[0]?.mergedPrs ?? 0
    repositoryLines.forEach((line, index) => {
      const repository = data.github?.topRepositories[index]
      line.content = repository
        ? `${String(index + 1).padStart(2, "0")} ${padEnd(repository.name, repositoryWidth)} ${padStart(formatInteger(repository.mergedPrs), 4)} ${activityBar(repository.mergedPrs, maximumMerged, 10)}`
        : index === 0 && data.github?.topRepositories.length === 0
          ? "> NO SHIPS YET — GO MAKE IT RAIN!"
          : ""
      line.fg = index === 0
        ? colors.yellow
        : index === 1
          ? colors.cyan
          : index === 2
            ? colors.magenta
            : index % 2 === 0
              ? colors.muted
              : colors.text
    })

    const compact = renderer.terminalWidth < 100
    agentHeader.content = compact ? "AGENT          24H      7D" : "AGENT          24H       7D   7D OUTPUT"
    divider.content = "═".repeat(compact ? 28 : 40)
    const maximumAgentTokens = Math.max(...data.tokens.agents.map((agent) => agent.last7Days.total), 1)
    const agentColors = [colors.green, colors.cyan, colors.magenta]
    data.tokens.agents.forEach((agent, index) => {
      const line = agentLines[index]
      const powerLine = agentPowerLines[index]
      if (!line || !powerLine) return
      const name = agent.agent.toUpperCase()
      const offline = agent.sources === 0 && agent.last7Days.total === 0
      line.content = offline
        ? `${padEnd(name, 12)}  NO LOCAL SOURCE`
        : compact
          ? `${padEnd(name, 12)}  ${padStart(usageText(agent.last24Hours), 7)}  ${padStart(usageText(agent.last7Days), 7)}`
          : `${padEnd(name, 12)}  ${padStart(usageText(agent.last24Hours), 7)}  ${padStart(usageText(agent.last7Days), 7)}  ${padStart(formatTokens(agent.last7Days.output), 9)}`
      const share = data.tokens.last7Days.total === 0
        ? 0
        : Math.round((agent.last7Days.total / data.tokens.last7Days.total) * 100)
      powerLine.content = offline
        ? "  ░ OFFLINE // NO LOCAL LOGS"
        : `  POWER [${activityBar(agent.last7Days.total, maximumAgentTokens, 8)}] ${share}% OF TOTAL`
      line.fg = agentColors[index] ?? colors.text
      powerLine.fg = agentColors[index] ?? colors.muted
    })
    agentTotal.content = compact
      ? `${padEnd("TOTAL", 12)}  ${padStart(usageText(data.tokens.last24Hours), 7)}  ${padStart(usageText(data.tokens.last7Days), 7)}`
      : `${padEnd("TOTAL", 12)}  ${padStart(usageText(data.tokens.last24Hours), 7)}  ${padStart(usageText(data.tokens.last7Days), 7)}  ${padStart(formatTokens(data.tokens.last7Days.output), 9)}`
    cacheText.content = `CACHE BOOST ${cachedShare(data.tokens.last7Days)}% // INCLUDED`
    const sources = data.tokens.agents.reduce((total, agent) => total + agent.sources, 0)
    sourceText.content = `${sources} LOCAL SOURCES // ROLLING CLOCK`
    statusText.content = data.warnings.length > 0
      ? `!! ${data.warnings.length} ALERT${data.warnings.length === 1 ? "" : "S"} // --JSON FOR DETAILS`
      : `● ONLINE // ${formatLocalTime(data.generatedAt).toUpperCase()}`
    statusText.fg = data.warnings.length > 0 ? colors.orange : colors.green
  }

  let refreshing = false
  let disposed = false
  const refresh = async () => {
    if (refreshing || disposed) return
    refreshing = true
    statusText.content = "↻ RE-SCANNING…"
    statusText.fg = colors.cyan
    try {
      const data = await collectStandupData()
      if (!disposed) update(data)
    } catch (error) {
      if (!disposed) {
        statusText.content = truncate((error as Error).message, renderer.terminalWidth - 30).toUpperCase()
        statusText.fg = colors.orange
      }
    } finally {
      refreshing = false
    }
  }

  renderer.keyInput.on("keypress", (key) => {
    if (key.name === "q") {
      disposed = true
      renderer.destroy()
    } else if (key.name === "r") {
      void refresh()
    }
  })

  await refresh()
}
