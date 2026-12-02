import { createReadStream } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import { delimiter } from "node:path"
import { createInterface } from "node:readline"

export interface RecentFiles {
  files: string[]
  warnings: string[]
}

export function splitConfiguredPaths(value: string | undefined): string[] {
  return (value ?? "")
    .split(delimiter)
    .map((path) => path.trim())
    .filter(Boolean)
}

export async function findRecentFiles(root: string, sinceMs: number, suffix: string): Promise<RecentFiles> {
  const files: string[] = []
  const warnings: string[] = []

  async function walk(path: string): Promise<void> {
    let entries
    try {
      entries = await readdir(path, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        warnings.push(`Cannot read ${root}: ${(error as Error).message}`)
      }
      return
    }

    for (const entry of entries) {
      const entryPath = `${path}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(entryPath)
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith(suffix)) continue

      try {
        const metadata = await stat(entryPath)
        if (metadata.mtimeMs >= sinceMs) files.push(entryPath)
      } catch (error) {
        warnings.push(`Cannot inspect ${entryPath}: ${(error as Error).message}`)
      }
    }
  }

  await walk(root)
  return { files, warnings }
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
