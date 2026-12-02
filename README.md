# Standup

Standup is a Rust terminal dashboard for merged GitHub pull requests and local Claude Code, Codex, and OpenCode usage. It shows the last 24 hours, 7 days, and 30 days.

Run `cargo run --release` to open the dashboard, or `cargo run --release -- --json` for a report. To install the binary on your path, run `cargo install --locked --path .`. Use `standup --help` for keyboard controls and source overrides.

Shipping uses the active `gh` login. Local usage remains available when GitHub is offline. The JSON report flags partial GitHub results with `truncated` and lists unpriced models in each token window. Recorded costs, including zero, take precedence over estimates.

Run `cargo test --locked` for the regression suite. The Unix CLI fixtures use Python 3 and exercise terminal behavior with tmux when available. They create temporary profiles, SQLite databases, pricing feeds, and a stub GitHub CLI. The Windows keyboard test runs on all platforms.
