use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use anyhow::Result;
use chrono::DateTime;
use rayon::prelude::*;
use serde::Deserialize;

use super::{
    aggregation::{numeric, summarize_agent},
    files::{find_logs, read_lines, split_configured_paths, unique_paths},
    prefer_duplicate,
};
use crate::types::{AgentUsage, CollectorOptions, Speed, TokenEvent, TokenUsage};

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct CacheSplit {
    ephemeral_5m_input_tokens: Option<u64>,
    ephemeral_1h_input_tokens: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct UsageFields {
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_read_input_tokens: Option<u64>,
    cache_creation_input_tokens: Option<u64>,
    cache_creation: Option<CacheSplit>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct ClaudeIteration {
    #[serde(flatten)]
    fields: UsageFields,
    #[serde(rename = "type")]
    kind: Option<String>,
    model: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct ClaudeUsage {
    #[serde(flatten)]
    fields: UsageFields,
    speed: Option<Speed>,
    iterations: Option<Vec<ClaudeIteration>>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct ClaudeMessage {
    id: Option<String>,
    role: Option<String>,
    model: Option<String>,
    usage: Option<ClaudeUsage>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeRow {
    timestamp: Option<String>,
    uuid: Option<String>,
    #[serde(rename = "sessionId")]
    session_id: Option<String>,
    #[serde(rename = "session_id")]
    legacy_session_id: Option<String>,
    request_id: Option<String>,
    #[serde(rename = "costUSD")]
    cost_usd: Option<f64>,
    #[serde(rename = "isSidechain")]
    is_sidechain: Option<bool>,
    #[serde(rename = "is_sidechain")]
    legacy_is_sidechain: Option<bool>,
    message: Option<ClaudeMessage>,
    data: Option<ClaudeData>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct ClaudeData {
    message: Option<ClaudeProgress>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct ClaudeProgress {
    timestamp: Option<String>,
    #[serde(alias = "requestId")]
    request_id: Option<String>,
    #[serde(alias = "costUSD")]
    cost_usd: Option<f64>,
    #[serde(alias = "isSidechain")]
    is_sidechain: Option<bool>,
    message: Option<ClaudeMessage>,
}

fn discover_profiles(home_dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(home_dir) else {
        return vec![];
    };
    entries
        .flatten()
        .filter_map(|entry| {
            if !entry.file_name().to_string_lossy().starts_with(".claude") {
                return None;
            }
            let profile = entry.path();
            fs::read_dir(profile.join("projects")).ok()?;
            Some(profile)
        })
        .collect()
}

fn message_cache_split(iterations: Option<&Vec<ClaudeIteration>>) -> Option<CacheSplit> {
    let messages: Vec<_> = iterations
        .into_iter()
        .flatten()
        .filter(|iteration| iteration.kind.as_deref() == Some("message"))
        .collect();
    if messages.is_empty()
        || messages.iter().any(|iteration| {
            iteration.fields.cache_creation.as_ref().is_none_or(|s| {
                s.ephemeral_5m_input_tokens.is_none() && s.ephemeral_1h_input_tokens.is_none()
            })
        })
    {
        return None;
    }
    Some(CacheSplit {
        ephemeral_5m_input_tokens: Some(
            messages
                .iter()
                .map(|iteration| {
                    numeric(
                        iteration
                            .fields
                            .cache_creation
                            .as_ref()
                            .and_then(|split| split.ephemeral_5m_input_tokens),
                    )
                })
                .sum(),
        ),
        ephemeral_1h_input_tokens: Some(
            messages
                .iter()
                .map(|iteration| {
                    numeric(
                        iteration
                            .fields
                            .cache_creation
                            .as_ref()
                            .and_then(|split| split.ephemeral_1h_input_tokens),
                    )
                })
                .sum(),
        ),
    })
}

fn normalize_usage(
    fields: &UsageFields,
    split: Option<&CacheSplit>,
) -> (TokenUsage, Option<u64>, bool) {
    let input = numeric(fields.input_tokens);
    let output = numeric(fields.output_tokens);
    let cache_read = numeric(fields.cache_read_input_tokens);
    let split = split.filter(|s| {
        (s.ephemeral_5m_input_tokens.is_some() || s.ephemeral_1h_input_tokens.is_some())
            && fields.cache_creation_input_tokens.is_none_or(|n| {
                n == numeric(s.ephemeral_5m_input_tokens) + numeric(s.ephemeral_1h_input_tokens)
            })
    });
    let cache_write = split
        .map(|split| {
            numeric(split.ephemeral_5m_input_tokens) + numeric(split.ephemeral_1h_input_tokens)
        })
        .unwrap_or_else(|| numeric(fields.cache_creation_input_tokens));
    (
        TokenUsage {
            input,
            output,
            reasoning: 0,
            cache_read,
            cache_write,
            total: input + output + cache_read + cache_write,
            estimated_cost_usd: 0.0,
            ..Default::default()
        },
        split.and_then(|split| split.ephemeral_1h_input_tokens),
        split.is_some(),
    )
}

fn create_events(
    message: &ClaudeMessage,
    timestamp: i64,
    request_id: Option<&str>,
    session_id: &str,
    fallback_id: &str,
    recorded_cost_usd: Option<f64>,
    is_sidechain: bool,
) -> Vec<TokenEvent> {
    let Some(usage) = &message.usage else {
        return vec![];
    };
    let aggregated_split = message_cache_split(usage.iterations.as_ref());
    let split = aggregated_split
        .as_ref()
        .or(usage.fields.cache_creation.as_ref());
    let (normalized, cache_write1h, cache_write_split) = normalize_usage(&usage.fields, split);
    let message_id = message.id.as_deref().unwrap_or(fallback_id);
    let id = request_id
        .map(|request_id| format!("{message_id}:{request_id}"))
        .unwrap_or_else(|| format!("{message_id}:{session_id}"));
    let mut events = vec![];
    if normalized.total > 0 {
        let mut event = TokenEvent::new(id.clone(), timestamp, normalized);
        event.model = message.model.clone();
        event.recorded_cost_usd = recorded_cost_usd;
        event.cache_write1h = cache_write1h;
        event.cache_write_split = cache_write_split;
        event.speed = usage.speed.unwrap_or_default();
        event.dedupe_key = message.id.clone();
        event.request_id = request_id.map(str::to_owned);
        event.session_id = Some(session_id.to_string());
        event.is_sidechain = is_sidechain;
        events.push(event);
    }
    for (index, iteration) in usage
        .iterations
        .iter()
        .flatten()
        .enumerate()
        .filter(|(_, iteration)| iteration.kind.as_deref() == Some("advisor_message"))
    {
        let (advisor, advisor1h, advisor_split) =
            normalize_usage(&iteration.fields, iteration.fields.cache_creation.as_ref());
        if advisor.total == 0 {
            continue;
        }
        let mut event = TokenEvent::new(format!("{id}:advisor:{index}"), timestamp, advisor);
        event.model = iteration.model.clone();
        event.cache_write1h = advisor1h;
        event.cache_write_split = advisor_split;
        event.dedupe_key = message
            .id
            .as_ref()
            .map(|id| format!("{id}:advisor:{index}"));
        event.request_id = request_id.map(str::to_owned);
        event.session_id = Some(session_id.to_string());
        event.is_sidechain = is_sidechain;
        events.push(event);
    }
    events
}

fn read_claude_file(path: &Path) -> Result<(Vec<TokenEvent>, usize)> {
    let mut events = vec![];
    let mut line_number = 0;
    let mut invalid_records = 0;
    let skipped = read_lines(path, |line| {
        line_number += 1;
        if !line.contains("\"usage\"") || !line.contains("\"timestamp\"") {
            return;
        }
        let Ok(row) = serde_json::from_str::<ClaudeRow>(line) else {
            invalid_records += 1;
            return;
        };
        let session_id = row
            .session_id
            .as_deref()
            .or(row.legacy_session_id.as_deref())
            .unwrap_or("unknown");
        if let Some(message) = &row.message
            && message.usage.is_some()
            && message
                .role
                .as_deref()
                .is_none_or(|role| role == "assistant")
            && let Some(timestamp) = row.timestamp.as_deref().and_then(parse_timestamp)
        {
            let fallback = row
                .uuid
                .clone()
                .unwrap_or_else(|| format!("{}:{line_number}", path.display()));
            events.extend(create_events(
                message,
                timestamp,
                row.request_id.as_deref(),
                session_id,
                &fallback,
                row.cost_usd,
                row.is_sidechain
                    .or(row.legacy_is_sidechain)
                    .unwrap_or(false),
            ));
        }
        if let Some(progress) = row.data.and_then(|data| data.message)
            && let Some(message) = &progress.message
            && message.usage.is_some()
            && let Some(timestamp) = progress.timestamp.as_deref().and_then(parse_timestamp)
        {
            events.extend(create_events(
                message,
                timestamp,
                progress.request_id.as_deref(),
                session_id,
                &format!("{}:{line_number}:progress", path.display()),
                progress.cost_usd,
                progress.is_sidechain.unwrap_or(false),
            ));
        }
    })?;
    Ok((events, skipped + invalid_records))
}

fn parse_timestamp(timestamp: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(timestamp)
        .ok()
        .map(|date| date.timestamp_millis())
}

fn reconcile_claude(mut events: HashMap<String, TokenEvent>) -> Vec<TokenEvent> {
    let mut named = HashMap::new();
    for e in events
        .values()
        .filter(|e| e.request_id.is_some() && e.dedupe_key.is_some())
    {
        named
            .entry((e.session_id.clone(), e.dedupe_key.clone()))
            .or_insert_with(Vec::new)
            .push(e.id.clone());
    }
    let aliases: Vec<_> = events
        .values()
        .filter(|e| e.request_id.is_none())
        .filter_map(|e| {
            let matches = named.get(&(e.session_id.clone(), e.dedupe_key.clone()))?;
            (matches.len() == 1).then(|| (e.id.clone(), matches[0].clone()))
        })
        .collect();
    for (id, canonical) in aliases {
        if let Some(event) = events.remove(&id) {
            prefer_duplicate(
                &mut events,
                TokenEvent {
                    id: canonical,
                    ..event
                },
            );
        }
    }
    events.into_values().collect()
}

pub fn collect_claude_usage(
    options: &CollectorOptions,
    identities: &mut std::collections::HashSet<String>,
) -> Result<AgentUsage> {
    let configured = split_configured_paths(std::env::var("STANDUP_CLAUDE_DIRS").ok());
    let profiles = if configured.is_empty() {
        std::env::var_os("CLAUDE_CONFIG_DIR")
            .map(|p| vec![PathBuf::from(p)])
            .unwrap_or_else(|| discover_profiles(&options.home_dir))
    } else {
        configured
    };
    let events = Mutex::new(HashMap::new());
    let sources = Mutex::new(0);

    let warnings = Mutex::new(vec![]);
    unique_paths(profiles).par_iter().for_each(|profile| {
        let recent = find_logs(&profile.join("projects"));
        if recent.readable {
            *sources.lock().unwrap() += 1;
        } else {
            warnings.lock().unwrap().push(format!(
                "Claude Code: missing or unreadable projects in {}",
                profile.display()
            ));
        }
        warnings.lock().unwrap().extend(recent.warnings);
        recent
            .files
            .par_iter()
            .for_each(|path| match read_claude_file(path) {
                Ok((file_events, skipped)) => {
                    if skipped > 0 {
                        warnings.lock().unwrap().push(format!(
                            "Skipped {skipped} invalid UTF-8 or malformed usage records in {}",
                            path.display()
                        ));
                    }
                    let mut events = events.lock().unwrap();

                    for event in file_events {
                        prefer_duplicate(&mut events, event);
                    }
                }
                Err(error) => warnings
                    .lock()
                    .unwrap()
                    .push(format!("Claude Code: {error}")),
            });
    });
    let canonical = reconcile_claude(events.into_inner().unwrap());
    let now = options.now.timestamp_millis();
    for e in &canonical {
        if (now - 30 * crate::types::DAY_MS..=now + 300000).contains(&e.timestamp) {
            identities.extend(e.dedupe_key.iter().chain(e.request_id.iter()).cloned());
        }
    }
    Ok(summarize_agent(
        "Claude Code",
        sources.into_inner().unwrap(),
        canonical,
        options.now,
        warnings.into_inner().unwrap(),
        options.pricing.clone(),
    ))
}
