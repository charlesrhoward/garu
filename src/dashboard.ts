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
  background: "#0b1020",
  panel: "#121a2c",
  border: "#2c3a54",
  text: "#e6edf7",
  muted: "#8190a8",
  cyan: "#5ce1e6",
  green: "#7ee787",
  violet: "#d2a8ff",
  yellow: "#f2cc60",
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

  const header = box({ height: 2, flexDirection: "row", justifyContent: "space-between" })
  header.add(text("STANDUP", colors.cyan))
  const accountText = text("Loading GitHub and local agent logs…", colors.muted)
  header.add(accountText)
  main.add(header)

  const summary = box({ height: 5, flexDirection: "row", gap: 1 })
  main.add(summary)
  const createCard = (label: string, color: string) => {
    const card = box({
      flexGrow: 1,
      paddingX: 1,
      flexDirection: "column",
      backgroundColor: colors.panel,
      border: true,
      borderColor: colors.border,
    })
    card.add(text(label, colors.muted))
    const value = text("…", color)
    card.add(value)
    summary.add(card)
    return value
  }
  const prs24 = createCard("PRS SHIPPED · 24H", colors.green)
  const prs7d = createCard("PRS SHIPPED · 7D", colors.green)
  const tokens24 = createCard("TOKENS · 24H", colors.violet)
  const tokens7d = createCard("TOKENS · 7D", colors.violet)

  const content = box({ flexGrow: 1, minHeight: 14, flexDirection: "row", gap: 1 })
  main.add(content)

  const repositoryPanel = box({
    width: "52%",
    paddingX: 1,
    flexDirection: "column",
    backgroundColor: colors.panel,
    border: true,
    borderColor: colors.border,
    title: "TOP 10 REPOSITORIES · 7 DAYS",
    titleColor: colors.cyan,
  })
  repositoryPanel.add(text("   REPOSITORY                                  PRS", colors.muted))
  const repositoryLines = Array.from({ length: 10 }, () => text("", colors.text))
  repositoryLines.forEach((line) => repositoryPanel.add(line))
  content.add(repositoryPanel)

  const agentPanel = box({
    flexGrow: 1,
    paddingX: 1,
    flexDirection: "column",
    backgroundColor: colors.panel,
    border: true,
    borderColor: colors.border,
    title: "TOKENS BY CODING AGENT",
    titleColor: colors.violet,
  })
  agentPanel.add(text("AGENT          24H       7D   7D OUTPUT", colors.muted))
  const agentLines = Array.from({ length: 3 }, () => text("", colors.text))
  agentLines.forEach((line) => agentPanel.add(line))
  agentPanel.add(text("────────────────────────────────────────", colors.border))
  const agentTotal = text("", colors.violet)
  agentPanel.add(agentTotal)
  const cacheText = text("", colors.muted)
  agentPanel.add(cacheText)
  const sourceText = text("", colors.muted)
  agentPanel.add(sourceText)
  content.add(agentPanel)

  const footer = box({ height: 2, flexDirection: "row", justifyContent: "space-between" })
  footer.add(text("r refresh   q quit", colors.yellow))
  const statusText = text("Collecting metrics…", colors.muted)
  footer.add(statusText)
  main.add(footer)

  const usageText = (usage: TokenUsage) => formatTokens(usage.total)
  const update = (data: StandupData) => {
    prs24.content = data.github ? formatInteger(data.github.last24Hours) : "—"
    prs7d.content = data.github ? formatInteger(data.github.last7Days) : "—"
    tokens24.content = usageText(data.tokens.last24Hours)
    tokens7d.content = usageText(data.tokens.last7Days)
    accountText.content = data.github
      ? `@${data.github.account} · ${formatLocalTime(data.generatedAt)}`
      : "GitHub unavailable · local usage shown"

    const repositoryWidth = Math.max(12, Math.min(40, Math.floor(renderer.terminalWidth * 0.52) - 14))
    repositoryLines.forEach((line, index) => {
      const repository = data.github?.topRepositories[index]
      line.content = repository
        ? `${String(index + 1).padStart(2)}  ${padEnd(repository.name, repositoryWidth)}  ${padStart(formatInteger(repository.mergedPrs), 4)}`
        : index === 0 && data.github?.topRepositories.length === 0
          ? "No merged PRs in this window"
          : ""
      line.fg = index % 2 === 0 ? colors.text : colors.muted
    })

    data.tokens.agents.forEach((agent, index) => {
      const line = agentLines[index]
      if (!line) return
      line.content = agent.sources === 0 && agent.last7Days.total === 0
        ? `${padEnd(agent.agent, 12)}  no local source`
        : `${padEnd(agent.agent, 12)}  ${padStart(usageText(agent.last24Hours), 7)}  ${padStart(usageText(agent.last7Days), 7)}  ${padStart(formatTokens(agent.last7Days.output), 9)}`
    })
    agentTotal.content = `${padEnd("TOTAL", 12)}  ${padStart(usageText(data.tokens.last24Hours), 7)}  ${padStart(usageText(data.tokens.last7Days), 7)}  ${padStart(formatTokens(data.tokens.last7Days.output), 9)}`
    cacheText.content = `${cachedShare(data.tokens.last7Days)}% cached · cache included in totals`
    const sources = data.tokens.agents.reduce((total, agent) => total + agent.sources, 0)
    sourceText.content = `${sources} local sources · exact rolling windows`
    statusText.content = data.warnings.length > 0
      ? `${data.warnings.length} warning${data.warnings.length === 1 ? "" : "s"} · use --json for details`
      : `Updated ${formatLocalTime(data.generatedAt)}`
  }

  let refreshing = false
  let disposed = false
  const refresh = async () => {
    if (refreshing || disposed) return
    refreshing = true
    statusText.content = "Refreshing…"
    try {
      const data = await collectStandupData()
      if (!disposed) update(data)
    } catch (error) {
      if (!disposed) statusText.content = truncate((error as Error).message, renderer.terminalWidth - 22)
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
