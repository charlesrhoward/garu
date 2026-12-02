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

use crate::types::{CollectorOptions, DAY_MS, GitHubMetrics, RepositoryShipping, ShippingWindow};

const SEARCH_QUERY: &str = "query($q: String!, $cursor: String) {\n  search(type: ISSUE, query: $q, first: 100, after: $cursor) {\n    issueCount\n    pageInfo { hasNextPage endCursor }\n    nodes {\n      __typename\n      ... on PullRequest {\n        number\n        mergedAt\n        repository { nameWithOwner }\n      }\n    }\n  }\n}";

// Count each rolling window independently of the 1,000 searchable detail rows.
const TOTALS_QUERY: &str = "query($day: String!, $week: String!, $month: String!) {
  viewer { login }
  day: search(type: ISSUE, query: $day, first: 1) { issueCount }
  week: search(type: ISSUE, query: $week, first: 1) { issueCount }
  month: search(type: ISSUE, query: $month, first: 1) { issueCount }
}";

#[derive(Deserialize)]
struct TotalsResponse {
    data: TotalsData,
}
#[derive(Deserialize)]
struct TotalsData {
    viewer: Viewer,
    day: SearchCount,
    week: SearchCount,
    month: SearchCount,
}
#[derive(Deserialize)]
struct Viewer {
    login: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchCount {
    issue_count: u64,
}

fn merge_range(now: DateTime<Utc>, days: i64) -> String {
    let timestamp = |time: DateTime<Utc>| time.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    format!(
        "{}..{}",
        timestamp(now - chrono::Duration::days(days)),
        timestamp(now)
    )
}

fn fetch_totals(
    now: DateTime<Utc>,
    deadline: Instant,
    commands: &GitHubCommands,
) -> Result<TotalsData> {
    let mut args = vec![
        "api".into(),
        "graphql".into(),
        "-f".into(),
        format!("query={TOTALS_QUERY}"),
    ];
    for (alias, days) in [("day", 1), ("week", 7), ("month", 30)] {
        args.extend([
            "-f".into(),
            format!(
                "{alias}=is:pr is:merged author:@me merged:{}",
                merge_range(now, days)
            ),
        ]);
    }
    let response: TotalsResponse = serde_json::from_str(&run_github(&args, deadline, commands)?)?;
    Ok(response.data)
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitHubPullRequest {
    number: u64,
    closed_at: String,
    repository: GitHubRepository,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GitHubRepository {
    name_with_owner: String,
}

#[derive(Deserialize)]
struct GraphQLResponse {
    data: Option<GraphQLData>,
}

#[derive(Deserialize)]
struct GraphQLData {
    search: Option<GraphQLSearch>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQLSearch {
    issue_count: Option<usize>,
    page_info: GraphQLPageInfo,
    nodes: Vec<Option<GraphQLNode>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQLPageInfo {
    has_next_page: bool,
    end_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GraphQLNode {
    #[serde(rename = "__typename")]
    kind: String,
    number: Option<u64>,
    merged_at: Option<String>,
    repository: Option<GitHubRepository>,
}

struct SearchResult {
    pull_requests: Vec<GitHubPullRequest>,
    truncated: bool,
    source: &'static str,
}

// Registration and cancellation share a lock so quitting cannot race a new fallback process.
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

fn fetch_rest(
    account: &str,
    range: &str,
    deadline: Instant,
    commands: &GitHubCommands,
) -> Result<SearchResult> {
    let output = run_github(
        &[
            "search".into(),
            "prs".into(),
            "--author".into(),
            account.into(),
            "--merged-at".into(),
            range.to_owned(),
            "--sort".into(),
            "updated".into(),
            "--order".into(),
            "desc".into(),
            "--limit".into(),
            "1000".into(),
            "--json".into(),
            "number,closedAt,repository".into(),
        ],
        deadline,
        commands,
    )?;
    let mut pull_requests: Vec<GitHubPullRequest> = serde_json::from_str(&output)?;
    let truncated = pull_requests.len() >= 1000;
    let mut seen = HashSet::new();
    pull_requests.retain(|pr| seen.insert((pr.repository.name_with_owner.clone(), pr.number)));
    Ok(SearchResult {
        truncated,
        pull_requests,
        source: "rest",
    })
}

fn fetch_graphql(
    account: &str,
    range: &str,
    deadline: Instant,
    commands: &GitHubCommands,
) -> Result<SearchResult> {
    let query = format!("is:pr is:merged author:{account} merged:{range} sort:updated-desc");
    let mut pull_requests = vec![];
    let mut seen = HashSet::new();
    let mut cursor: Option<String> = None;
    let mut count = 0;
    let mut cursors = HashSet::new();
    let mut has_next_page = true;
    while has_next_page && pull_requests.len() < 1000 {
        let mut args = vec![
            "api".into(),
            "graphql".into(),
            "-f".into(),
            format!("query={SEARCH_QUERY}"),
            "-f".into(),
            format!("q={query}"),
        ];
        if let Some(cursor) = &cursor {
            args.extend(["-f".into(), format!("cursor={cursor}")]);
        }
        let page = match run_github(&args, deadline, commands) {
            Ok(page) => page,
            Err(_) if !pull_requests.is_empty() => break,
            Err(error) => return Err(error),
        };
        let response: GraphQLResponse = serde_json::from_str(&page)?;
        let search = response
            .data
            .and_then(|data| data.search)
            .ok_or_else(|| anyhow!("GraphQL returned no search data"))?;
        count = count.max(search.issue_count.unwrap_or(0));
        for node in search.nodes.into_iter().flatten() {
            if node.kind != "PullRequest" || node.merged_at.is_none() || node.repository.is_none() {
                continue;
            }
            let repository = node.repository.unwrap();
            let key = format!(
                "{}#{}",
                repository.name_with_owner,
                node.number.unwrap_or(pull_requests.len() as u64)
            );
            if !seen.insert(key) {
                continue;
            }
            pull_requests.push(GitHubPullRequest {
                number: node.number.unwrap_or(0),
                closed_at: node.merged_at.unwrap(),
                repository,
            });
        }
        has_next_page = search.page_info.has_next_page;
        cursor = search.page_info.end_cursor;
        if cursor.as_ref().is_none_or(|c| !cursors.insert(c.clone())) || cursors.len() >= 10 {
            break;
        }
    }
    Ok(SearchResult {
        truncated: has_next_page || count > pull_requests.len(),
        pull_requests,
        source: "graphql",
    })
}

fn summarize_window(
    pull_requests: &[GitHubPullRequest],
    since_ms: i64,
    now_ms: i64,
) -> ShippingWindow {
    let mut repositories: HashMap<String, u64> = HashMap::new();
    let mut merged_prs = 0;
    for pull_request in pull_requests {
        let Ok(merged_at) = DateTime::parse_from_rfc3339(&pull_request.closed_at) else {
            continue;
        };
        let merged_at = merged_at.timestamp() * 1000;
        if merged_at < since_ms || merged_at > now_ms {
            continue;
        }
        merged_prs += 1;
        *repositories
            .entry(pull_request.repository.name_with_owner.clone())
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

pub fn collect_github(options: &CollectorOptions) -> Result<GitHubMetrics> {
    // GitHub indexes merge timestamps to the second. Use the same bounds for local summaries.
    let now = DateTime::from_timestamp(options.now.timestamp(), 0).unwrap();
    let now_ms = now.timestamp_millis();
    let range = merge_range(now, 30);
    let deadline = Instant::now() + Duration::from_secs(15);
    let commands = &options.github_commands;
    let totals = fetch_totals(now, deadline, commands).ok();
    let account = match &totals {
        Some(data) => data.viewer.login.clone(),
        None => run_github(
            &["api".into(), "user".into(), "--jq".into(), ".login".into()],
            deadline,
            commands,
        )?
        .trim()
        .to_owned(),
    };
    let details = fetch_graphql(&account, &range, deadline, commands).or_else(|err| {
        fetch_rest(&account, &range, deadline, commands)
            .map_err(|fallback| anyhow!("{err}; REST fallback: {fallback}"))
    });
    let result = match details {
        Ok(details) => details,
        Err(_) if totals.is_some() => SearchResult {
            pull_requests: Vec::new(),
            truncated: true,
            source: "graphql",
        },
        Err(error) => return Err(error),
    };
    let [mut day, mut week, mut month] = [1, 7, 30]
        .map(|days| summarize_window(&result.pull_requests, now_ms - days * DAY_MS, now_ms));
    let totals_exact = totals.is_some() || !result.truncated;
    let mut truncated = result.truncated;
    if let Some(totals) = totals {
        truncated |= month.merged_prs != totals.month.issue_count;
        day.merged_prs = totals.day.issue_count;
        week.merged_prs = totals.week.issue_count;
        month.merged_prs = totals.month.issue_count;
    }
    Ok(GitHubMetrics {
        account,
        last24_hours: day,
        last7_days: week,
        last30_days: month,
        totals_exact,
        truncated,
        source: result.source.to_string(),
    })
}
