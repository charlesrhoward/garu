# Standup

Standup is a Rust terminal dashboard for merged GitHub pull requests and local Claude Code, Codex, and OpenCode usage. It shows the last 24 hours, 7 days, and 30 days.

Install the prebuilt CLI and TUI on macOS or Linux (ARM64 and x86-64):

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://garu.sh/install.sh | sh
```

The installer verifies SHA-256 and installs to `~/.local/bin/standup`. Add that directory to your `PATH`, or pass `STANDUP_INSTALL_DIR=/your/bin` to `sh` to choose another location. Run `standup` to open the dashboard, `standup --json` for a report, or `standup --help` for controls and source overrides. To build from source, use `cargo install --locked --path .`.

Shipping uses the active `gh` login. Local usage remains available when GitHub is offline. The JSON report flags partial GitHub results with `truncated` and lists unpriced models in each token window. Recorded costs, including zero, take precedence over estimates.

Run `cargo test --locked` for the regression suite. The Unix CLI fixtures use Python 3 and exercise terminal behavior with tmux when available. They create temporary profiles, SQLite databases, pricing feeds, and a stub GitHub CLI. The Windows keyboard test runs on all platforms.

## Publishing a binary release

Build `standup` from one source revision with `cargo build --release --locked --target <triple>` on a native builder or with a cross-compiler. Collect all four executables under `target/<triple>/release/standup` for `aarch64-apple-darwin`, `x86_64-apple-darwin`, `aarch64-unknown-linux-musl`, and `x86_64-unknown-linux-musl`.

With Wrangler 4 on your PATH and a Cloudflare token with write access to the `garu-releases` R2 bucket in `CLOUDFLARE_API_TOKEN`, run:

```sh
python3 release/publish.py target
```

The publisher uploads each binary at a SHA-256-addressed URL and checks its public download byte for byte. It then replaces `install.sh` to activate the release. To roll back, republish the four saved binaries from the previous release.

The read-only download Worker is deployed with `wrangler deploy --config release/worker/wrangler.jsonc`. The `webrenew/garu-install` Vercel project serves the HTTPS redirects in `release/vercel/vercel.json`. Ordinary binary releases only require the publishing command.
