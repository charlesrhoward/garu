import { expect, test } from "bun:test"

test.skipIf(process.platform === "win32")("offline CLI contract", async () => {
  const child = Bun.spawn(["python3", "tests/regressions.py", process.execPath, "src/index.ts"], {
    stdout: "inherit",
    stderr: "inherit",
  })
  expect(await child.exited).toBe(0)
}, 120_000)
