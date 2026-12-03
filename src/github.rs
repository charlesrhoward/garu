use std::{
    collections::{HashMap, HashSet},
    io::{Read, Seek},
    process::{Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Result, anyhow, bail};
use chrono::{DateTime, Utc};
use serde::Deserialize;

use crate::types::{CollectorOptions, GitHubMetrics, RepositoryShipping, ShippingWindow};

const HISTORY_QUERY: &str = "query($cursor: String, $size: Int!) {
  viewer {
    login
    pullRequests(first: $size, after: $cursor, states: [MERGED],
                 orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { id mergedAt updatedAt repository { nameWithOwner } }
      pageInfo { hasNextPage endCursor }
    }
  }
}";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const HISTORY_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Deserialize)]
struct HistoryResponse {
    data: ViewerData,
    #[serde(default)]
    errors: Vec<serde::de::IgnoredAny>,
}

#[derive(Deserialize)]
struct ViewerData {
    viewer: Viewer,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Viewer {
    login: String,
    pull_requests: Connection,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Connection {
    nodes: Vec<MergedPr>,
    page_info: PageInfo,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageInfo {
    has_next_page: bool,
    end_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MergedPr {
    id: String,
    merged_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    repository: Repository,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Repository {
    name_with_owner: String,
}

// Registration and cancellation share a lock so quitting cannot race a new gh process.
#[derive(Default)]
pub struct GitHubCommands(Mutex<CommandState>);

#[derive(Default)]
struct CommandState {
    closed: bool,
    active: Option<Arc<shared_child::SharedChild>>,
}

impl GitHubCommands {
    pub fn cancel(&self) {
        let mut state = self.0.lock().unwrap();
        state.closed = true;
        if let Some(child) = state.active.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn run_github(args: &[String], deadline: Instant, commands: &GitHubCommands) -> Result<String> {
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .ok_or_else(|| anyhow!("GitHub collection timed out"))?;
    let mut stdout = tempfile::tempfile()?;
    let mut stderr = tempfile::tempfile()?;
    let mut command = Command::new("gh");
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    command
        .args(args)
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_PAGER", "cat")
        .stdin(Stdio::null())
        .stdout(stdout.try_clone()?)
        .stderr(stderr.try_clone()?);
    let child = {
        let mut state = commands.0.lock().unwrap();
        anyhow::ensure!(!state.closed, "GitHub collection cancelled");
        let child = Arc::new(shared_child::SharedChild::spawn(&mut command)?);
        state.active = Some(child.clone());
        child
    };
    let Some(status) = child.wait_timeout(remaining)? else {
        #[cfg(unix)]
        if !commands.0.lock().unwrap().closed {
            let _ = nix::sys::signal::killpg(
                nix::unistd::Pid::from_raw(child.id() as i32),
                nix::sys::signal::Signal::SIGKILL,
            );
        }
        let _ = child.kill();
        child.wait()?;
        bail!("GitHub collection timed out");
    };
    commands.0.lock().unwrap().active = None;
    let stream = if status.success() {
        &mut stdout
    } else {
        &mut stderr
    };
    stream.rewind()?;
    let mut out = String::new();
    stream.read_to_string(&mut out)?;
    if !status.success() {
        bail!("gh {status}: {}", out.trim());
    }
    Ok(out)
}

fn history_page(
    cursor: Option<&str>,
    size: u8,
    deadline: Instant,
    commands: &GitHubCommands,
) -> Result<Viewer> {
    let mut args = vec![
        "api".into(),
        "graphql".into(),
        "-f".into(),
        format!("query={HISTORY_QUERY}"),
        "-F".into(),
        format!("size={size}"),
    ];
    if let Some(cursor) = cursor {
        args.extend(["-f".into(), format!("cursor={cursor}")]);
    }
    let output = run_github(
        &args,
        deadline.min(Instant::now() + REQUEST_TIMEOUT),
        commands,
    )?;
    let response: HistoryResponse = serde_json::from_str(&output)?;
    anyhow::ensure!(
        response.errors.is_empty(),
        "GitHub returned incomplete PR history"
    );
    Ok(response.data.viewer)
}

fn collect_history(
    now: DateTime<Utc>,
    deadline: Instant,
    commands: &GitHubCommands,
) -> Result<GitHubMetrics> {
    let first = history_page(None, 100, deadline, commands)?;
    let account = first.login;
    let mut page = first.pull_requests;
    let head = |pr: &MergedPr| (pr.id.clone(), pr.updated_at);
    let initial_head = page.nodes.first().map(head);
    let mut cursors = HashSet::new();
    let mut overlap = false;
    let mut records = HashMap::new();
    let since = now - chrono::Duration::days(30);
    let partial_reason = loop {
        // Older updates cannot hide newer merges. A recently updated old merge
        // can appear anywhere on a page, so use updatedAt for the stopping rule.
        let reached_start = page.nodes.last().is_some_and(|pr| pr.updated_at < since);
        let empty = page.nodes.is_empty();
        for pr in page.nodes {
            overlap |= records.insert(pr.id.clone(), pr).is_some();
        }
        if reached_start || !page.page_info.has_next_page {
            if overlap {
                break Some("overlapping history pages".to_owned());
            }
            if cursors.is_empty() {
                break None;
            }
            // Updates can move PRs across an outstanding cursor. Verify the head
            // still identifies the same ordering before certifying multiple pages.
            break match history_page(None, 1, deadline, commands) {
                Ok(v)
                    if v.login == account
                        && v.pull_requests.nodes.first().map(head) == initial_head =>
                {
                    None
                }
                Ok(_) => Some("GitHub history changed during pagination".to_owned()),
                Err(err) => Some(err.to_string()),
            };
        }
        let Some(cursor) = page.page_info.end_cursor.filter(|c| !c.is_empty()) else {
            break Some("missing history cursor".to_owned());
        };
        if empty || !cursors.insert(cursor.clone()) {
            break Some("history pagination stopped advancing".to_owned());
        }
        match history_page(Some(&cursor), 100, deadline, commands) {
            Ok(viewer) => {
                anyhow::ensure!(
                    viewer.login == account,
                    "GitHub account changed during collection"
                );
                page = viewer.pull_requests;
            }
            Err(err) => break Some(err.to_string()),
        }
    };
    Ok(summarize(account, &records, now, partial_reason, "graphql"))
}

// Keep repository search available on GitHub hosts where the history query
// fails. Even an exhausted search can omit PRs, so its counts are always partial.
fn collect_rest(
    now: DateTime<Utc>,
    deadline: Instant,
    commands: &GitHubCommands,
    history_error: &anyhow::Error,
) -> Result<GitHubMetrics> {
    let account = run_github(
        &["api".into(), "user".into(), "--jq".into(), ".login".into()],
        deadline,
        commands,
    )?;
    let account = account.trim().to_owned();
    let format = |time: DateTime<Utc>| time.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let search = format!(
        "q=is:pr is:merged author:{account} merged:{}..{}",
        format(now - chrono::Duration::days(30)),
        format(now)
    );
    let mut records = HashMap::new();
    let mut reason = format!("using search after history failed ({history_error})");
    for page in 1..=10 {
        let fields = r#"[.items[] | if .pull_request.merged_at == null then null else {
            id: .node_id, mergedAt: .pull_request.merged_at, updatedAt: .updated_at,
            repository: {nameWithOwner: (.repository_url | split("/") | .[-2:] | join("/"))}
        } end]"#;
        let args = [
            "api".into(),
            "--method".into(),
            "GET".into(),
            "search/issues".into(),
            "-f".into(),
            search.clone(),
            "-F".into(),
            "per_page=100".into(),
            "-F".into(),
            format!("page={page}"),
            "--jq".into(),
            fields.into(),
        ];
        let result = run_github(&args, deadline, commands)
            .and_then(|output| Ok(serde_json::from_str::<Vec<Option<MergedPr>>>(&output)?));
        let rows = match result {
            Ok(rows) => rows,
            Err(err) if page > 1 => {
                reason.push_str(&format!(". Search page {page} failed ({err})"));
                break;
            }
            Err(err) => return Err(err),
        };
        let last = rows.len() < 100;
        for pr in rows.into_iter().flatten() {
            records.insert(pr.id.clone(), pr);
        }
        if last {
            break;
        }
    }
    Ok(summarize(account, &records, now, Some(reason), "rest"))
}

fn summarize_window<'a>(
    records: impl Iterator<Item = &'a MergedPr>,
    since: DateTime<Utc>,
    now: DateTime<Utc>,
) -> ShippingWindow {
    let mut repositories: HashMap<String, u64> = HashMap::new();
    let mut merged_prs = 0;
    for pr in records {
        if pr.merged_at.timestamp() < since.timestamp()
            || pr.merged_at.timestamp() > now.timestamp()
        {
            continue;
        }
        merged_prs += 1;
        *repositories
            .entry(pr.repository.name_with_owner.clone())
            .or_default() += 1;
    }
    let mut top_repositories: Vec<_> = repositories
        .into_iter()
        .map(|(name, merged_prs)| RepositoryShipping { name, merged_prs })
        .collect();
    top_repositories.sort_by(|left, right| {
        right
            .merged_prs
            .cmp(&left.merged_prs)
            .then_with(|| left.name.cmp(&right.name))
    });
    top_repositories.truncate(10);
    ShippingWindow {
        merged_prs,
        top_repositories,
    }
}

fn summarize(
    account: String,
    records: &HashMap<String, MergedPr>,
    now: DateTime<Utc>,
    partial_reason: Option<String>,
    source: &str,
) -> GitHubMetrics {
    let [day, week, month] = [1, 7, 30]
        .map(|days| summarize_window(records.values(), now - chrono::Duration::days(days), now));
    GitHubMetrics {
        account,
        last24_hours: day,
        last7_days: week,
        last30_days: month,
        totals_exact: partial_reason.is_none(),
        truncated: partial_reason.is_some(),
        partial_reason,
        source: source.to_owned(),
    }
}

pub fn collect_github(options: &CollectorOptions) -> Result<GitHubMetrics> {
    let now = DateTime::from_timestamp(options.now.timestamp(), 0).unwrap();
    let start = Instant::now();
    collect_history(now, start + HISTORY_TIMEOUT, &options.github_commands).or_else(|err| {
        collect_rest(
            now,
            Instant::now() + REQUEST_TIMEOUT,
            &options.github_commands,
            &err,
        )
        .map_err(|fallback| anyhow!("{err}; REST fallback: {fallback}"))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeDelta;

    #[test]
    fn all_windows_include_both_endpoints_at_github_timestamp_precision() {
        let now = DateTime::from_timestamp(1_800_000_000, 0).unwrap();
        let offsets = [
            TimeDelta::seconds(1),
            TimeDelta::zero(),
            -TimeDelta::days(1),
            -TimeDelta::days(1) - TimeDelta::seconds(1),
            -TimeDelta::days(7),
            -TimeDelta::days(7) - TimeDelta::seconds(1),
            -TimeDelta::days(30),
            -TimeDelta::days(30) - TimeDelta::seconds(1),
        ];
        let records = offsets
            .into_iter()
            .enumerate()
            .map(|(i, offset)| {
                let id = i.to_string();
                (
                    id.clone(),
                    MergedPr {
                        id,
                        merged_at: now + offset,
                        updated_at: now,
                        repository: Repository {
                            name_with_owner: "org/repo".into(),
                        },
                    },
                )
            })
            .collect();
        let metrics = summarize("me".into(), &records, now, None, "graphql");
        assert_eq!(
            [
                metrics.last24_hours.merged_prs,
                metrics.last7_days.merged_prs,
                metrics.last30_days.merged_prs
            ],
            [2, 4, 6]
        );
    }
}
