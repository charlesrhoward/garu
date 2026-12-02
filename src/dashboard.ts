import {
  BoxRenderable,
  TextAttributes,
  TextRenderable,
  createCliRenderer,
  type BoxOptions,
  type TextOptions,
} from "@opentui/core"
import { collectStandupData } from "./data"
import { cachedShare, formatInteger, formatLocalTime, formatTokens, padEnd, padStart, truncate } from "./format"
import type { StandupData, TokenUsage } from "./types"

const colors = {
  background: "#09090b",
  panel: "#101012",
  border: "#2b2b30",
  text: "#f4f4f5",
  muted: "#a1a1aa",
  faint: "#62626b",
  accent: "#b7f36b",
  warning: "#fbbf24",
}

function activityBar(value: number, maximum: number, width: number): string {
  const filled = value > 0 ? Math.max(1, Math.round((value / Math.max(maximum, 1)) * width)) : 0
  return `${"━".repeat(filled)}${"─".repeat(width - filled)}`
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
  const branding = box({ flexDirection: "column" })
  branding.add(text("standup", colors.text, { attributes: TextAttributes.BOLD }))
  branding.add(text("shipping and agent activity", colors.faint))
  header.add(branding)
  const accountText = text("connecting…", colors.muted, { alignSelf: "center" })
  header.add(accountText)
  main.add(header)

  const summary = box({ height: 4, flexDirection: "row", gap: 1 })
  main.add(summary)
  const createCard = (label: string, hint: string, accent = false) => {
    const card = box({
      flexGrow: 1,
      paddingX: 1,
      flexDirection: "column",
      border: ["bottom"],
      borderColor: colors.border,
    })
    card.add(text(label, colors.muted))
    const value = text("—", accent ? colors.accent : colors.text, { attributes: TextAttributes.BOLD })
    card.add(value)
    card.add(text(hint, colors.faint))
    summary.add(card)
    return value
  }
  const prs24 = createCard("PRs merged / 24h", "authored by you", true)
  const prs7d = createCard("PRs merged / 7d", "authored by you")
  const tokens24 = createCard("Tokens / 24h", "all coding agents")
  const tokens7d = createCard("Tokens / 7d", "all coding agents")

  const content = box({ flexGrow: 1, minHeight: 14, flexDirection: "row", gap: 1 })
  main.add(content)

  const repositoryPanel = box({
    width: "52%",
    paddingX: 1,
    flexDirection: "column",
    backgroundColor: colors.panel,
    border: true,
    borderColor: colors.border,
    title: " Shipping · 7 days ",
    titleColor: colors.muted,
  })
  const repositoryHeader = text("", colors.faint)
  repositoryPanel.add(repositoryHeader)
  const repositoryRows = Array.from({ length: 10 }, () => {
    const row = box({ height: 1, flexDirection: "row" })
    const rank = text("", colors.faint, { width: 3 })
    const name = text("", colors.text)
    const count = text("", colors.muted, { width: 5 })
    const activity = text("", colors.accent, { width: 10 })
    row.add(rank)
    row.add(name)
    row.add(count)
    row.add(activity)
    repositoryPanel.add(row)
    return { rank, name, count, activity }
  })
  content.add(repositoryPanel)

  const agentPanel = box({
    flexGrow: 1,
    paddingX: 1,
    flexDirection: "column",
    backgroundColor: colors.panel,
    border: true,
    borderColor: colors.border,
    title: " Agent tokens ",
    titleColor: colors.muted,
  })
  const agentHeader = text("", colors.faint)
  agentPanel.add(agentHeader)
  const agentLines = Array.from({ length: 3 }, () => text("", colors.text))
  agentLines.forEach((line) => agentPanel.add(line))
  const divider = text("", colors.border)
  agentPanel.add(divider)
  const agentTotal = text("", colors.accent, { attributes: TextAttributes.BOLD })
  agentPanel.add(agentTotal)
  const cacheText = text("", colors.muted)
  agentPanel.add(cacheText)
  const sourceText = text("", colors.faint)
  agentPanel.add(sourceText)
  content.add(agentPanel)

  const footer = box({
    height: 1,
    paddingX: 1,
    flexDirection: "row",
    justifyContent: "space-between",
    backgroundColor: colors.panel,
  })
  footer.add(text("r  refresh    q  quit", colors.muted))
  const statusText = text("loading local activity…", colors.faint)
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
      : "GitHub offline · local data"

    const repositoryWidth = Math.max(8, Math.min(38, Math.floor(renderer.terminalWidth * 0.52) - 22))
    repositoryHeader.content = `#  ${padEnd("REPOSITORY", repositoryWidth)} ${padStart("PRS", 4)} ACTIVITY`
    const maximumMerged = data.github?.topRepositories[0]?.mergedPrs ?? 0
    repositoryRows.forEach((row, index) => {
      const repository = data.github?.topRepositories[index]
      row.rank.content = repository ? String(index + 1).padStart(2, "0") : ""
      row.name.content = repository ? padEnd(repository.name, repositoryWidth) : ""
      row.count.content = repository ? padStart(formatInteger(repository.mergedPrs), 4) : ""
      row.activity.content = repository ? activityBar(repository.mergedPrs, maximumMerged, 10) : ""
      row.name.fg = index === 0 ? colors.text : colors.muted
      if (index === 0 && data.github?.topRepositories.length === 0) {
        row.rank.content = ""
        row.name.content = "No merged pull requests in this window."
        row.name.fg = colors.faint
      }
    })

    const compact = renderer.terminalWidth < 100
    agentHeader.content = compact ? "AGENT          24H      7D" : "AGENT          24H       7D   7D OUTPUT"
    divider.content = "─".repeat(compact ? 30 : 41)
    data.tokens.agents.forEach((agent, index) => {
      const line = agentLines[index]
      if (!line) return
      const offline = agent.sources === 0 && agent.last7Days.total === 0
      line.content = offline
        ? `${padEnd(agent.agent, 12)}  no local source`
        : compact
          ? `${padEnd(agent.agent, 12)}  ${padStart(usageText(agent.last24Hours), 7)}  ${padStart(usageText(agent.last7Days), 7)}`
          : `${padEnd(agent.agent, 12)}  ${padStart(usageText(agent.last24Hours), 7)}  ${padStart(usageText(agent.last7Days), 7)}  ${padStart(formatTokens(agent.last7Days.output), 9)}`
      line.fg = offline ? colors.faint : colors.text
    })
    agentTotal.content = compact
      ? `${padEnd("Total", 12)}  ${padStart(usageText(data.tokens.last24Hours), 7)}  ${padStart(usageText(data.tokens.last7Days), 7)}`
      : `${padEnd("Total", 12)}  ${padStart(usageText(data.tokens.last24Hours), 7)}  ${padStart(usageText(data.tokens.last7Days), 7)}  ${padStart(formatTokens(data.tokens.last7Days.output), 9)}`
    cacheText.content = `${cachedShare(data.tokens.last7Days)}% cached · included in totals`
    const sources = data.tokens.agents.reduce((total, agent) => total + agent.sources, 0)
    sourceText.content = `${sources} local sources · rolling windows`
    statusText.content = data.warnings.length > 0
      ? `${data.warnings.length} warning${data.warnings.length === 1 ? "" : "s"} · --json for details`
      : `updated ${formatLocalTime(data.generatedAt)}`
    statusText.fg = data.warnings.length > 0 ? colors.warning : colors.accent
  }

  let refreshing = false
  let disposed = false
  const refresh = async () => {
    if (refreshing || disposed) return
    refreshing = true
    statusText.content = "refreshing…"
    statusText.fg = colors.muted
    try {
      const data = await collectStandupData()
      if (!disposed) update(data)
    } catch (error) {
      if (!disposed) {
        statusText.content = truncate((error as Error).message, renderer.terminalWidth - 24)
        statusText.fg = colors.warning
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
