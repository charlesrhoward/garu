import { createReadStream } from "node:fs"
import { readdir, stat, realpath } from "node:fs/promises"
import { delimiter } from "node:path"
import { createInterface } from "node:readline"

export interface RecentFiles {
  readable: boolean
  files: string[]
  warnings: string[]
}

export function splitConfiguredPaths(value: string | undefined): string[] {
  return (value ?? "")
    .split(delimiter)
    .map((path) => path.trim())
    .filter(Boolean)
}

export async function uniquePaths(paths: string[]): Promise<string[]> {
  const canonical = await Promise.all(paths.map(path => realpath(path).catch(() => path)))
  return [...new Set(canonical)]
}

export async function findLogs(root: string): Promise<RecentFiles> {
  const files: string[] = []
  const warnings: string[] = []

  const seen = new Set<string>()
  let readable = false
  async function walk(path: string): Promise<void> {
    let entries
    try {
      const target = await realpath(path)
      if (seen.has(target)) return
      seen.add(target)
      entries = await readdir(path, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        warnings.push(`Cannot read ${root}: ${(error as Error).message}`)
      }
      return
    }

    readable = true
    for (const entry of entries) {
      const entryPath = `${path}/${entry.name}`
      try {
        if (entry.isDirectory()) { await walk(entryPath); continue }
        if (!entry.isSymbolicLink() && !entry.name.endsWith(".jsonl")) continue
        const target = await realpath(entryPath)
        const metadata = await stat(target)
        if (metadata.isDirectory()) await walk(target)
        else if (metadata.isFile() && entry.name.endsWith(".jsonl") && !seen.has(target)) {
          seen.add(target)
          files.push(target)
        }
      } catch (error) {
        warnings.push(`Cannot inspect ${entryPath}: ${(error as Error).message}`)
      }
    }
  }

  await walk(root)
  return { files, warnings, readable }
}

export async function readLines(path: string, onLine: (line: string) => void): Promise<void> {
  const input = createReadStream(path, { encoding: "utf8" })
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) onLine(line)
  } finally {
    lines.close()
    input.destroy()
  }
}

export async function mapConcurrent<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0
  const run = async () => {
    while (nextIndex < items.length) {
      const item = items[nextIndex++]
      if (item !== undefined) await worker(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run))
}
