# Garu

Garu is a terminal dashboard that shows your authored pull requests that were merged alongside your local coding-agent token usage over the last 24 hours, 7 days, and 30 days. Run `garu` for the interactive dashboard or `garu --json` for a report.

## Install

On macOS or Linux (ARM64 and x86-64), run:

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://garu.sh/install.sh | sh
```

The installer checks the binary's SHA-256 digest and places it in `~/.local/bin`. Add that directory to your `PATH` if needed. To choose a different directory, pass `GARU_INSTALL_DIR=/your/bin` to `sh`. The installer is also available at [the Vercel production URL](https://garu-install.vercel.app/install.sh).

When upgrading from 0.1.0, update scripts and shell aliases to call `garu` and use the `GARU_` prefix for configuration variables. If you use offline pricing, copy your saved `pricing.json` to `~/.cache/garu/pricing.json` or set `GARU_PRICING_CACHE` to its path.

## Use

```sh
garu            # Open the interactive dashboard
garu --compact  # Open just the four metric cards
garu --json     # Print a report for scripts or pipelines
garu --update   # Update garu to the latest release
garu --help     # List controls and data source overrides
```

Press `1`, `2`, or `3` to switch time windows, `r` to refresh, and `q` to quit. The dashboard refreshes every five minutes.

On macOS, Garu defaults to `MallocSpaceEfficient=1` to release more memory after each scan. To opt out for a run, use `MallocSpaceEfficient=0 garu`.

Press `c` to hide or show the tables. Small windows automatically show just the metrics and restore the tables when enlarged. The cards use large digits with small baseline units and switch to text in a short pane. A cost of `$2,696+` appears as `$2.7k+` on the card. The Agent tokens table shows the full dollar amount. The `+` means some usage could not be priced.

For a floating window inside tmux, run:

```sh
tmux display-popup -E -w 64 -h 16 'garu --compact'
```

Garu reads the merged PR history of your active GitHub CLI account and counts each PR once by its merge timestamp, regardless of who merged it. When GitHub returns incomplete history or only search results are available, the counts and repository breakdown are partial. The PR card shows the last confirmed count as `stale` when available, or the observed count as `partial`. A history scan can take up to two minutes on a busy account. Individual requests time out after 15 seconds and the REST fallback has a separate 15-second budget. The Shipping panel shows the latest observed breakdown. JSON lists up to ten repositories per window in `topRepositories`. When collection is incomplete, JSON sets `totalsExact: false` and `truncated: true` and includes the reason in `warnings`.

Token usage comes from local agent logs and remains available when GitHub is offline. Small token counts include the word `tokens`, and larger counts use `k`, `m`, `b`, or `t`. The JSON report lists unpriced models in each token window. Recorded costs, including zero, take precedence over estimates.

### Supported usage sources

Garu detects these sources on macOS and Linux. The rolling windows use the timestamp of each recorded request. Additional harnesses appear in the report when Garu finds their session logs.

| Harness | Local records read |
| --- | --- |
| Claude Code | Claude profile project transcripts |
| Codex | Codex session JSONL |
| OpenCode | OpenCode SQLite messages |
| Antigravity | `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript.jsonl` (and `~/.gemini/antigravity`, `~/.gemini/antigravity-ide`) |
| Gemini CLI | `~/.gemini/tmp/*/chats/session-*.json` and `.jsonl` |
| GitHub Copilot CLI | Per-call `session.usage_record` events in `~/.copilot/session-state/*/events.jsonl` |
| OpenClaw | `~/.openclaw/agents/*/sessions/*.jsonl` |
| Pi | Session JSONL under `~/.pi/agent/sessions/` |
| Qwen Code | `~/.qwen/projects/*/chats/*.jsonl` |
| Cline, Roo Code, Kilo Code | Each editor extension's `tasks/*/ui_messages.json` in VS Code, Code - Insiders, VSCodium, or Cursor user global storage |

Usage requires a timestamp and recorded token counts. Older Copilot sessions with only a shutdown summary contribute no tokens. Garu credits turns found in both Pi and OpenClaw to Pi. Use `garu --json` for every detected harness when the terminal table is too short to show them all.

[Current Cline records uncached input separately](https://github.com/cline/cline/blob/main/apps/vscode/src/sdk/message-translator.ts). Classic Cline requests tagged with the `openai` or `litellm` provider include cache tokens in the prompt count. Garu subtracts them once. Older Cline histories missing request or provider metadata use the current convention and can [overstate cached input](https://github.com/cline/cline/issues/11037).

Roo Code and Kilo Code use cache-inclusive input by default. [Older Roo versions](https://github.com/RooCodeInc/Roo-Code/pull/8954) recorded uncached Anthropic input in the same fields. Garu recognizes those rows when the cache count exceeds the reported input. Ambiguous older rows can undercount uncached input.

## Build and test

```sh
cargo install --locked --path .
cargo test --locked
```

The Unix regression suite uses Python 3 and exercises the dashboard through tmux when available. Tests create temporary agent profiles, SQLite databases, pricing feeds, and a stub GitHub CLI.

## Publish a binary release

Build all four targets from one source revision with `cargo build --release --locked --target <triple>` on a native builder or with a cross-compiler.

| Platform | Rust target |
| --- | --- |
| Apple Silicon Mac | `aarch64-apple-darwin` |
| Intel Mac | `x86_64-apple-darwin` |
| ARM64 Linux | `aarch64-unknown-linux-musl` |
| x86-64 Linux | `x86_64-unknown-linux-musl` |

Collect the executables under `target/<triple>/release/garu`. With Wrangler 4 on your PATH and a Cloudflare token with write access to the `garu-releases` bucket in `CLOUDFLARE_API_TOKEN`, run:

```sh
python3 release/publish.py target
```

The publisher uploads each binary at a URL containing its SHA-256 digest and checks the public download byte for byte. It then updates `install.sh` to activate the release. To roll back, republish the four saved binaries from the previous release.

To deploy changes to the download Worker, run `wrangler deploy --config release/worker/wrangler.jsonc`. The `webrenew/garu-install` Vercel project serves the [Garu homepage](https://garu.sh) from `release/vercel/public/` and redirects `/install.sh` to the download Worker. The project is connected to this repository with `release/vercel` as its root directory. A commit to `main` that changes `release/vercel/` deploys to production, and a pull request that changes it gets a preview deployment. Vercel skips the build for commits that leave `release/vercel/` unchanged. Running `vercel deploy` from `release/vercel/` no longer works, because Vercel looks for the root directory inside the upload.

To refresh the interactive website demo, run `python3 release/capture_demo.py /path/to/garu` with the released binary, tmux, Chrome, and Python Playwright installed. The script records synthetic sessions, checks every browser row against the terminal capture, and writes the frames and static previews to `release/vercel/public/assets/`. The browser replays the ANSI colors and glyphs with the bundled xterm.js 6.0.0.

## License

Garu is licensed under the [Apache License, Version 2.0](LICENSE).
