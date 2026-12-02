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
  const controller = new AbortController()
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

  const content = box({ flexGrow: 1, minHeight: 0, flexBasis: 0, overflow: "hidden", flexDirection: "row", gap: 1 })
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
    flexGrow: 1, minWidth: 0, flexBasis: 0, overflow: "hidden",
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
    height: 1, flexShrink: 0,
    paddingX: 1,
    flexDirection: "row",
    justifyContent: "space-between",
    backgroundColor: colors.panel,
  })
  footer.add(text("tab  period · r  refresh · q  quit", colors.muted))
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
    const costText = (u: TokenUsage) => u.unpricedModels?.length && !u.pricedEvents ? "—" :
      formatCurrency(u.estimatedCostUSD) + (u.unpricedModels?.length ? "+" : "")
    costCard.value.content = costText(usage)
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
        row.name.content = shipping ? "No merged PRs" : "GitHub unavailable"
        row.name.fg = colors.faint
      }
    })

    const panelWidth = Math.floor((renderer.terminalWidth - 2) * .48) - 5
    const rows = [...data.tokens.agents.map(a => ({name:a.agent, usage:a[period.key], offline:!a.sources && !a[period.key].total})),
      {name:"Total",usage,offline:false}]
    const columns = [
      ["AGENT", ...rows.map(r => r.name)],
      ["TOTAL", ...rows.map(r => usageText(r.usage))],
      ["OUTPUT", ...rows.map(r => formatTokens(r.usage.output))],
      ["COST", ...rows.map(r => costText(r.usage))],
      ["CACHED", ...rows.map(r => `${cachedShare(r.usage)}%`)],
    ]
    const widths = columns.map(c => Math.max(...c.map(s => s.length)))
    const fits = (indices: number[]) => indices.reduce((sum,i) => sum + widths[i]!, indices.length-1) <= panelWidth
    const visible = [[0,1,2,3,4],[0,1,2,3],[0,1,3],[0,1]].find(fits) ?? [0]
    const rowText = (row: number) => visible.map(i => i === 0 ? padEnd(columns[i]![row]!, widths[i]!) :
      padStart(columns[i]![row]!,widths[i]!)).join(" ")
    agentHeader.content = rowText(0)
    divider.content = "─".repeat(Math.max(0,panelWidth))
    data.tokens.agents.forEach((agent,index) => {
      const line = agentLines[index]!
      line.content = rows[index]!.offline ? `${agent.agent}  no local source` : rowText(index+1)
      line.fg = rows[index]!.offline ? colors.faint : colors.text
    })
    agentTotal.content = rowText(rows.length)
    cacheText.content = `${formatTokens(usage.cacheRead + usage.cacheWrite)} cached · included in total`
    const sources = data.tokens.agents.reduce((total, agent) => total + agent.sources, 0)
    const pricingNote = data.tokens.pricingSource ? `${data.tokens.pricingSource} estimate` : "recorded costs"
    const unpricedNote = (usage.unpricedModels?.length ?? 0) > 0 ? ` · ${(usage.unpricedModels?.length ?? 0)} unpriced` : ""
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
      const data = await collectStandupData({signal: controller.signal})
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
    controller.abort()
    refreshSchedule.dispose()
  }
  renderer.on("resize", () => { if (currentData) update(currentData) })
  renderer.on("destroy", dispose)

  renderer.keyInput.on("keypress", (key) => {
    if (key.name === "q") {
      dispose()
      renderer.destroy()
      process.exit(0)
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
