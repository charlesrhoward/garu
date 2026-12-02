import {
  BoxRenderable,
  TextAttributes,
  TextRenderable,
  createTimeline,
  type CliRenderer,
} from "@opentui/core"

const BAYER_MATRIX = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
] as const
const SHADES = [" ", "·", "░", "▒", "▓", "█"] as const
const COMPACT_FRAMES = ["░▒▓", "▒▓█", "▓█▓", "█▓▒", "▓▒░", "▒░▒"] as const
const LOOP_DURATION_MS = 4_800
const TAU = Math.PI * 2

type LoadingMode = "initial" | "refresh" | "hidden"

interface LoadingColors {
  background: string
  text: string
  muted: string
  faint: string
  accent: string
}

function clamp(value: number): number {
  return Math.max(0, Math.min(1, value))
}

export function renderDitherFrame(width: number, height: number, phase: number): string {
  const rows: string[] = []

  for (let y = 0; y < height; y += 1) {
    let row = ""
    const ny = height === 1 ? 0 : (y / (height - 1)) * 2 - 1

    for (let x = 0; x < width; x += 1) {
      const nx = width === 1 ? 0 : (x / (width - 1)) * 2 - 1
      const waveCenter = Math.sin(nx * 3.2 - phase) * 0.3
      const carrier = 0.78 + Math.sin(nx * 13 - phase * 2 + ny * 5) * 0.22
      const wave = Math.exp(-Math.abs(ny - waveCenter) * 5.5) * carrier
      const radius = Math.sqrt((nx * 0.92) ** 2 + (ny * 1.65) ** 2)
      const ringRadius = 0.53 + Math.sin(phase) * 0.06
      const ring = Math.exp(-Math.abs(radius - ringRadius) * 11)
      const scanPosition = Math.sin(phase) * 0.92
      const scan = Math.exp(-Math.abs(nx - scanPosition) * 20) * (1 - Math.abs(ny) * 0.35)
      const noiseFloor = (Math.sin(nx * 7 + ny * 4 + phase) + 1) * 0.025
      const intensity = 0.025 + wave * 0.65 + ring * 0.55 + scan * 0.48 + noiseFloor
      const threshold = ((BAYER_MATRIX[y % 4]![x % 4]! + 0.5) / 16 - 0.5) * 0.32
      const shadeIndex = Math.min(SHADES.length - 1, Math.floor(clamp(intensity + threshold) * SHADES.length))
      row += SHADES[shadeIndex]
    }

    rows.push(row)
  }

  return rows.join("\n")
}

export function createLoadingState(
  renderer: CliRenderer,
  statusText: TextRenderable,
  colors: LoadingColors,
) {
  let mode: LoadingMode = "hidden"
  const playhead = { time: 0 }

  const root = new BoxRenderable(renderer, {
    flexGrow: 1,
    minHeight: 14,
    flexDirection: "column",
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: colors.background,
    visible: false,
  })
  const kicker = new TextRenderable(renderer, {
    content: "S T A N D U P   /   S Y N C",
    fg: colors.faint,
  })
  const field = new TextRenderable(renderer, { content: "", fg: colors.accent })
  const readout = new TextRenderable(renderer, {
    content: "",
    fg: colors.text,
    attributes: TextAttributes.BOLD,
  })
  const sources = new TextRenderable(renderer, {
    content: "github + local coding agents",
    fg: colors.muted,
  })
  root.add(kicker)
  root.add(field)
  root.add(readout)
  root.add(sources)

  const draw = () => {
    const width = Math.max(24, Math.min(72, renderer.terminalWidth - 12))
    const height = Math.max(6, Math.min(9, renderer.terminalHeight - 20))
    const phase = (playhead.time / LOOP_DURATION_MS) * TAU
    const dotCount = Math.floor(playhead.time / 320) % 4
    const compactFrame = COMPACT_FRAMES[Math.floor(playhead.time / 120) % COMPACT_FRAMES.length]!

    field.content = renderDitherFrame(width, height, phase)
    readout.content = `FETCHING DATA${".".repeat(dotCount)}${" ".repeat(3 - dotCount)}  ${compactFrame}`

    if (mode === "refresh") {
      statusText.content = `${compactFrame} fetching data`
      statusText.fg = colors.accent
    }
  }

  const timeline = createTimeline({
    duration: LOOP_DURATION_MS,
    frameRate: 12,
    loop: true,
    autoplay: false,
  }, renderer)
  timeline.add(playhead, {
    time: LOOP_DURATION_MS,
    duration: LOOP_DURATION_MS,
    ease: "linear",
    loop: true,
    onUpdate: draw,
  })

  return {
    root,
    setMode(nextMode: LoadingMode) {
      mode = nextMode
      root.visible = mode === "initial"

      if (mode === "hidden") {
        timeline.pause()
        return
      }

      if (mode === "initial") {
        statusText.content = "q  quit"
        statusText.fg = colors.faint
      }

      draw()
      timeline.play()
    },
  }
}
