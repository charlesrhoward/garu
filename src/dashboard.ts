import {
  BoxRenderable,
  TextAttributes,
  TextRenderable,
  createCliRenderer,
  type BoxOptions,
  type TextOptions,
} from "@opentui/core"
import { collectStandupData } from "./data"
import { cachedShare, formatCurrency, formatInteger, formatLocalTime, formatTokens, padEnd, padStart, truncate } from "./format"
import { createLoadingState } from "./loading"
import { PERIODS, type StandupData, type TokenUsage } from "./types"

const AUTO_REFRESH_MS = 5 * 60 * 1000

export function createRefreshSchedule(task: () => Promise<void>, intervalMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let disposed = false

  const scheduleNext = () => {
    if (disposed) return
    timer = setTimeout(() => void run(), intervalMs)
  }

  const run = async () => {
    if (running || disposed) return
    running = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined

    try {
      await task()
    } finally {
      running = false
      scheduleNext()
    }
  }

  return {
    run,
    dispose() {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    },
  }
}

const colors = {
  background: "#09090b",
  panel: "#101012",
  selection: "#1d2818",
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

  let selectedPeriodIndex = 0
  let currentData: StandupData | null = null
  const periodBar = box({ height: 1, flexDirection: "row", gap: 1 })
  const periodTabs = PERIODS.map((period) => {
    const tab = box({ height: 1, paddingX: 1, backgroundColor: colors.panel })
    const label = text(period.label, colors.muted)
    tab.add(label)
    periodBar.add(tab)
    return { tab, label }
  })
  const periodDescription = text("", colors.faint, { alignSelf: "center" })
  periodBar.add(periodDescription)
  main.add(periodBar)

  const summary = box({ height: 5, flexDirection: "row", gap: 1 })
  main.add(summary)
  const createCard = (label: string) => {
    const card = box({
      flexGrow: 1,
      flexBasis: 0,
      minWidth: 0,
      paddingX: 1,
      flexDirection: "column",
      backgroundColor: colors.panel,
      border: true,
      borderStyle: "rounded",
      borderColor: colors.border,
    })
    card.add(text(label, colors.muted))
    const value = text("—", colors.text, { attributes: TextAttributes.BOLD })
    card.add(value)
    const hint = text("", colors.faint)
    card.add(hint)
    summary.add(card)
    return { value, hint }
  }
  const prsCard = createCard("PRs merged")
  const tokensCard = createCard("Total tokens")
  const outputCard = createCard("Output tokens")
  const costCard = createCard("Estimated cost")

  const content = box({ flexGrow: 1, minHeight: 14, flexDirection: "row", gap: 1 })
  main.add(content)

  const repositoryPanel = box({
    width: "52%",
    paddingX: 1,
    flexDirection: "column",
    backgroundColor: colors.panel,
    border: true,
    borderColor: colors.border,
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
  footer.add(text("tab / ← →  period    r  refresh · auto 5m    q  quit", colors.muted))
  const statusText = text("loading local activity…", colors.faint)
  footer.add(statusText)
  const loading = createLoadingState(renderer, statusText, colors)
  main.add(loading.root)
  main.add(footer)

  const usageText = (usage: TokenUsage) => formatTokens(usage.total)
  const updatePeriodTabs = () => {
    periodTabs.forEach((tab, index) => {
      const selected = index === selectedPeriodIndex
      tab.tab.backgroundColor = selected ? colors.selection : colors.panel
      tab.label.fg = selected ? colors.accent : colors.muted
      tab.label.attributes = selected ? TextAttributes.BOLD : TextAttributes.NONE
      tab.label.content = selected ? `● ${PERIODS[index]!.label}` : `  ${PERIODS[index]!.label}`
    })
    periodDescription.content = `showing ${PERIODS[selectedPeriodIndex]!.label.toLowerCase()}`
  }

  const update = (data: StandupData) => {
    currentData = data
    updatePeriodTabs()
    const period = PERIODS[selectedPeriodIndex]!
    const shipping = data.github?.[period.key]
    const usage = data.tokens[period.key]

    prsCard.value.content = shipping ? formatInteger(shipping.mergedPrs) : "—"
    prsCard.value.fg = colors.accent
    tokensCard.value.content = usageText(usage)
    outputCard.value.content = formatTokens(usage.output)
    costCard.value.content = data.tokens.pricingSource
      ? `${formatCurrency(usage.estimatedCostUSD)}${data.tokens.unpricedModels.length > 0 ? "+" : ""}`
      : "—"
    for (const card of [prsCard, tokensCard, outputCard, costCard]) {
      card.hint.content = period.label.toLowerCase()
    }
    accountText.content = data.github
      ? `@${data.github.account} · ${formatLocalTime(data.generatedAt)}`
      : "GitHub offline · local data"

    repositoryPanel.title = ` Shipping · ${period.label} `
    const repositories = shipping?.topRepositories ?? []
    const repositoryWidth = Math.max(8, Math.min(38, Math.floor(renderer.terminalWidth * 0.52) - 22))
    repositoryHeader.content = `#  ${padEnd("REPOSITORY", repositoryWidth)} ${padStart("PRS", 4)} ACTIVITY`
    const maximumMerged = repositories[0]?.mergedPrs ?? 0
    repositoryRows.forEach((row, index) => {
      const repository = repositories[index]
      row.rank.content = repository ? String(index + 1).padStart(2, "0") : ""
      row.name.content = repository ? padEnd(repository.name, repositoryWidth) : ""
      row.count.content = repository ? padStart(formatInteger(repository.mergedPrs), 4) : ""
      row.activity.content = repository ? activityBar(repository.mergedPrs, maximumMerged, 10) : ""
      row.name.fg = index === 0 ? colors.text : colors.muted
      if (index === 0 && repositories.length === 0) {
        row.name.content = "No merged pull requests in this window."
        row.name.fg = colors.faint
      }
    })

    const compact = renderer.terminalWidth < 100
    agentHeader.content = compact ? "AGENT           TOTAL    OUTPUT     COST" : "AGENT           TOTAL    OUTPUT     COST  CACHED"
    divider.content = "─".repeat(compact ? 39 : 50)
    const costText = (cost: number, unpricedModels: string[]) => {
      if (!data.tokens.pricingSource || (cost === 0 && unpricedModels.length > 0)) return "—"
      return `${formatCurrency(cost)}${unpricedModels.length > 0 ? "+" : ""}`
    }
    data.tokens.agents.forEach((agent, index) => {
      const line = agentLines[index]
      if (!line) return
      const agentUsage = agent[period.key]
      const offline = agent.sources === 0 && agentUsage.total === 0
      line.content = offline
        ? `${padEnd(agent.agent, 12)}  no local source`
        : compact
          ? `${padEnd(agent.agent, 12)}  ${padStart(usageText(agentUsage), 7)}  ${padStart(formatTokens(agentUsage.output), 7)}  ${padStart(costText(agentUsage.estimatedCostUSD, agent.unpricedModels), 7)}`
          : `${padEnd(agent.agent, 12)}  ${padStart(usageText(agentUsage), 8)}  ${padStart(formatTokens(agentUsage.output), 8)}  ${padStart(costText(agentUsage.estimatedCostUSD, agent.unpricedModels), 8)}  ${padStart(`${cachedShare(agentUsage)}%`, 6)}`
      line.fg = offline ? colors.faint : colors.text
    })
    agentTotal.content = compact
      ? `${padEnd("Total", 12)}  ${padStart(usageText(usage), 7)}  ${padStart(formatTokens(usage.output), 7)}  ${padStart(costText(usage.estimatedCostUSD, data.tokens.unpricedModels), 7)}`
      : `${padEnd("Total", 12)}  ${padStart(usageText(usage), 8)}  ${padStart(formatTokens(usage.output), 8)}  ${padStart(costText(usage.estimatedCostUSD, data.tokens.unpricedModels), 8)}  ${padStart(`${cachedShare(usage)}%`, 6)}`
    cacheText.content = `${formatTokens(usage.cacheRead + usage.cacheWrite)} cached · included in total`
    const sources = data.tokens.agents.reduce((total, agent) => total + agent.sources, 0)
    const pricingNote = data.tokens.pricingSource ? `${data.tokens.pricingSource} estimate` : "pricing unavailable"
    const unpricedNote = data.tokens.unpricedModels.length > 0 ? ` · ${data.tokens.unpricedModels.length} unpriced` : ""
    sourceText.content = `${sources} sources · ${pricingNote}${unpricedNote}`
    statusText.content = data.warnings.length > 0
      ? `${data.warnings.length} warning${data.warnings.length === 1 ? "" : "s"} · --json for details`
      : `updated ${formatLocalTime(data.generatedAt)}`
    statusText.fg = data.warnings.length > 0 ? colors.warning : colors.accent
  }

  const selectPeriod = (index: number) => {
    selectedPeriodIndex = (index + PERIODS.length) % PERIODS.length
    updatePeriodTabs()
    if (currentData) update(currentData)
  }

  let disposed = false
  const refresh = async () => {
    if (disposed) return
    const initialLoad = currentData === null
    loading.setMode(initialLoad ? "initial" : "refresh")
    summary.visible = !initialLoad
    content.visible = !initialLoad
    try {
      const data = await collectStandupData()
      if (!disposed) update(data)
    } catch (error) {
      if (!disposed) {
        statusText.content = truncate((error as Error).message, renderer.terminalWidth - 40)
        statusText.fg = colors.warning
      }
    } finally {
      if (!disposed) {
        loading.setMode("hidden")
        summary.visible = true
        content.visible = true
      }
    }
  }

  const refreshSchedule = createRefreshSchedule(refresh, AUTO_REFRESH_MS)
  const dispose = () => {
    disposed = true
    refreshSchedule.dispose()
  }
  renderer.on("destroy", dispose)

  renderer.keyInput.on("keypress", (key) => {
    if (key.name === "q") {
      dispose()
      renderer.destroy()
      return
    }
    if (key.name === "r") {
      void refreshSchedule.run()
      return
    }
    if (key.name === "tab" || key.name === "right") selectPeriod(selectedPeriodIndex + 1)
    if (key.name === "left") selectPeriod(selectedPeriodIndex - 1)
    if (["1", "2", "3"].includes(key.name)) selectPeriod(Number(key.name) - 1)
  })

  updatePeriodTabs()
  await refreshSchedule.run()
}
