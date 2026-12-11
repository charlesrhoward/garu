mod dashboard;
mod data;
mod format;
mod github;
mod loading;
mod pricing;
mod types;
mod update;
mod usage;

use std::io::Write;

use anyhow::Result;
use data::collect_garu_data;
use types::CollectorOptions;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const HELP: &str = concat!(
    "garu ",
    env!("CARGO_PKG_VERSION"),
    "\n\nShipping and coding-agent usage in your terminal.\n\nUSAGE\n  garu              Open the terminal dashboard\n  garu --compact    Open just the four metric cards\n  garu --json       Print metrics as JSON\n  garu --update     Update garu to the latest release\n  garu --help       Show this help\n  garu --version    Show the version\n\nDASHBOARD KEYS\n  Tab / left / right   Switch between 24 hours, 7 days, and 30 days\n  1 / 2 / 3            Select a time period directly\n  c                    Collapse or expand the tables in a full-size window\n  r                    Refresh metrics immediately\n  q / Ctrl+C           Quit\n\n  Metrics refresh automatically every 5 minutes without hiding the dashboard.\n\nDATA\n  Merged PRs authored by the active GitHub CLI account (@me).\n  Local token usage from Claude Code, Codex, OpenCode, Antigravity, Gemini CLI, Pi,\n  OpenClaw, Qwen Code, GitHub Copilot CLI, and the Cline, Roo Code and Kilo Code editor extensions.\n  Cached tokens are included. Repeated Claude messages and Codex snapshots are deduplicated.\n  Estimated USD costs use recorded costs when present and LiteLLM model prices\n  otherwise. JSON includes estimatedCostUSD and unpricedModels for every window.\n  Set GARU_PRICING_OFFLINE=1 to use only cached prices.\n\nLOCAL SOURCE OVERRIDES (platform path separator)\n  GARU_CLAUDE_DIRS   Claude profile directories; default: CLAUDE_CONFIG_DIR or ~/.claude*\n  GARU_CODEX_DIRS    Codex profile directories; default: CODEX_HOME or ~/.codex\n  GARU_OPENCODE_DBS  OpenCode database paths\n"
);

fn main() {
    if let Err(error) = run() {
        eprintln!("garu: {error}");
        std::process::exit(1);
    }
}

#[cfg(target_os = "macos")]
fn enable_space_efficient_allocator(args: &[String]) {
    use std::{os::unix::process::CommandExt, process::Command};

    if std::env::var_os("MallocSpaceEfficient").is_some() {
        return;
    }
    // Apple's allocator reads this at startup. exec keeps the PID and terminal.
    let error = match std::env::current_exe() {
        Ok(exe) => Command::new(exe)
            .args(args)
            .env("MallocSpaceEfficient", "1")
            .exec(),
        Err(error) => error,
    };
    eprintln!("garu: continuing with the current allocator after restart failed: {error}");
}

fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if let Some(unknown) = args.iter().find(|arg| {
        !matches!(
            arg.as_str(),
            "--compact" | "--json" | "--update" | "--help" | "-h" | "-v" | "--version"
        )
    }) {
        anyhow::bail!("Unknown option: {unknown}\n\n{HELP}");
    }
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        println!("{HELP}");
        return Ok(());
    }
    if args.iter().any(|arg| arg == "--version" || arg == "-v") {
        println!("{VERSION}");
        return Ok(());
    }
    if args.iter().any(|arg| arg == "--update") {
        anyhow::ensure!(
            args.len() == 1,
            "--update cannot be combined with other options"
        );
        return update::run_update();
    }
    #[cfg(target_os = "macos")]
    enable_space_efficient_allocator(&args);
    if args.iter().any(|arg| arg == "--json") {
        let data = collect_garu_data(&CollectorOptions::default())?;
        serde_json::to_writer_pretty(std::io::stdout().lock(), &data)?;
        writeln!(std::io::stdout())?;
        return Ok(());
    }
    dashboard::run_dashboard(args.iter().any(|arg| arg == "--compact"))
}
