use std::{collections::HashMap, path::Path, sync::Mutex};

use anyhow::Result;
use chrono::DateTime;
use rayon::prelude::*;
use serde::Deserialize;

use super::{
    aggregation::{numeric, subtract_usage, summarize_agent},
    files::{find_logs, read_lines, split_configured_paths, unique_paths},
    prefer_duplicate,
};
use crate::types::{AgentUsage, CollectorOptions, DAY_MS, Speed, TokenEvent, TokenUsage};

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct CodexTokenUsage {
    input_tokens: Option<u64>,
    cached_input_tokens: Option<u64>,
    cache_write_input_tokens: Option<u64>,
    cache_creation_tokens: Option<u64>,
    output_tokens: Option<u64>,
    reasoning_output_tokens: Option<u64>,
    total_tokens: Option<u64>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct CodexRow {
    timestamp: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    model: Option<String>,
    response_id: Option<String>,
    usage: Option<CodexTokenUsage>,
    payload: Option<CodexPayload>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct CodexPayload {
    id: Option<String>,
    #[serde(rename = "type")]
    kind: Option<String>,
    model: Option<String>,
    model_name: Option<String>,
    response_id: Option<String>,

    usage: Option<CodexTokenUsage>,
    thread_token_usage: Option<CodexTokenUsage>,
    thread_settings: Option<ThreadSettings>,
    info: Option<TokenInfo>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct ThreadSettings {
    model: Option<String>,
    service_tier: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "snake_case")]
struct TokenInfo {
    model: Option<String>,
    model_name: Option<String>,
    total_token_usage: Option<CodexTokenUsage>,
    last_token_usage: Option<CodexTokenUsage>,
    last_usage_includes_reasoning: Option<bool>,
}

fn normalize_usage(raw: &CodexTokenUsage, includes_reasoning: bool) -> TokenUsage {
    let input_with_cache = numeric(raw.input_tokens);
    let cache_read = numeric(raw.cached_input_tokens);
    let input = input_with_cache.saturating_sub(cache_read);
    let reasoning = numeric(raw.reasoning_output_tokens);
    let output =
        numeric(raw.output_tokens).saturating_sub(if includes_reasoning { reasoning } else { 0 });
    let cache_write = numeric(raw.cache_write_input_tokens.or(raw.cache_creation_tokens));
    TokenUsage {
        input,
        output,
        reasoning,
        cache_read,
        cache_write,
        total: raw
            .total_tokens
            .filter(|n| *n > 0)
            .unwrap_or(input + output + reasoning + cache_read + cache_write),
        estimated_cost_usd: 0.0,
        ..Default::default()
    }
}

fn same_raw_usage(left: &CodexTokenUsage, right: &CodexTokenUsage) -> bool {
    numeric(left.input_tokens) == numeric(right.input_tokens)
        && numeric(left.cached_input_tokens) == numeric(right.cached_input_tokens)
        && numeric(left.cache_write_input_tokens.or(left.cache_creation_tokens))
            == numeric(
                right
                    .cache_write_input_tokens
                    .or(right.cache_creation_tokens),
            )
        && numeric(left.output_tokens) == numeric(right.output_tokens)
        && numeric(left.reasoning_output_tokens) == numeric(right.reasoning_output_tokens)
        && numeric(left.total_tokens) == numeric(right.total_tokens)
}

fn service_tier(value: Option<&str>) -> Speed {
    match value {
        Some("fast" | "priority") => Speed::Fast,
        Some("flex") => Speed::Flex,
        Some("ultrafast") => Speed::Ultrafast,
        _ => Speed::Standard,
    }
}

fn read_codex_file(path: &Path, since_ms: i64) -> Result<(Vec<TokenEvent>, usize)> {
    let mut events = HashMap::<String, TokenEvent>::new();
    let mut session = path.to_string_lossy().into_owned();
    let mut ordinal = 0;
    let mut pending: Option<(String, CodexTokenUsage, Option<CodexTokenUsage>)> = None;
    let mut anonymous: Option<(String, CodexTokenUsage, CodexTokenUsage)> = None;
    let mut previous_snapshot_id = None;
    let mut previous: Option<TokenUsage> = None;
    let mut current_model: Option<String> = None;
    let mut current_speed = Speed::Standard;

    let mut invalid_records = 0;
    let skipped = read_lines(path, |line| {
        if !line.contains("\"usage\"")
            && !line.contains("\"token_count\"")
            && !line.contains("\"turn_context\"")
            && !line.contains("\"thread_settings_applied\"")
            && !line.contains("\"session_meta\"")
        {
            return;
        }
        let Ok(row) = serde_json::from_str::<CodexRow>(line) else {
            invalid_records += 1;
            return;
        };
        let payload = row.payload.unwrap_or_default();
        if row.kind.as_deref() == Some("session_meta") {
            if let Some(id) = payload.id {
                session = id;
            }
            return;
        }
        if row.kind.as_deref() == Some("turn_context") {
            current_model = payload
                .model
                .or(payload.model_name)
                .or_else(|| current_model.clone());
            return;
        }
        if payload.kind.as_deref() == Some("thread_settings_applied") {
            if let Some(settings) = payload.thread_settings {
                current_model = settings.model.or_else(|| current_model.clone());
                current_speed = service_tier(settings.service_tier.as_deref());
            }
            return;
        }
        let Some(timestamp) = row
            .timestamp
            .as_deref()
            .and_then(|value| DateTime::parse_from_rfc3339(value).ok())
            .map(|date| date.timestamp_millis())
        else {
            return;
        };
        let model = payload
            .model
            .clone()
            .or(payload.model_name.clone())
            .or_else(|| {
                payload
                    .info
                    .as_ref()
                    .and_then(|info| info.model.clone().or(info.model_name.clone()))
            })
            .or(row.model)
            .or(current_model.clone());
        let direct_usage = row.usage.or_else(|| {
            if row.kind.as_deref() == Some("token_usage_record") {
                payload.usage.clone()
            } else {
                None
            }
        });
        if let Some(direct_usage) = direct_usage {
            let response_id = row.response_id.or(payload.response_id);
            let usage = normalize_usage(&direct_usage, true);
            if let Some(response_id) = response_id
                && usage.total > 0
            {
                let id = format!("response:{response_id}");
                let matched = anonymous.take().filter(|(_, raw, total)| {
                    !events.contains_key(&id)
                        && (same_raw_usage(raw, &direct_usage)
                            || payload
                                .thread_token_usage
                                .as_ref()
                                .is_some_and(|t| same_raw_usage(total, t)))
                });
                if let Some((key, _, _)) = matched {
                    if let Some(copy) = events.remove(&key) {
                        prefer_duplicate(
                            &mut events,
                            TokenEvent {
                                id: id.clone(),
                                ..copy
                            },
                        );
                    }
                    previous_snapshot_id = Some(id.clone());
                    pending = None;
                } else {
                    pending = Some((id.clone(), direct_usage, payload.thread_token_usage));
                }
                let mut event = TokenEvent::new(id, timestamp, usage);
                event.model = model;
                event.speed = current_speed;
                prefer_duplicate(&mut events, event);
            }
            return;
        }
        if row.kind.as_deref() != Some("event_msg")
            || payload.kind.as_deref() != Some("token_count")
        {
            return;
        }
        let Some(info) = payload.info else { return };
        let (Some(last_raw), Some(total_raw)) = (info.last_token_usage, info.total_token_usage)
        else {
            return;
        };
        let includes_reasoning = info.last_usage_includes_reasoning != Some(false);
        let current = normalize_usage(&total_raw, true);
        let last = normalize_usage(&last_raw, includes_reasoning);
        let repeated = previous.as_ref().is_some_and(|p| p.total == current.total);
        let mut id = payload
            .response_id
            .or(row.response_id)
            .map(|id| format!("response:{id}"));
        if let Some((key, raw, thread)) = pending.take()
            && id.is_none()
            && (same_raw_usage(&raw, &last_raw)
                || thread.is_some_and(|t| same_raw_usage(&t, &total_raw)))
        {
            id = Some(key);
        }
        if repeated
            && let Some(key) = &id
            && let Some((prior, _, _)) = &anonymous
            && Some(prior) == previous_snapshot_id.as_ref()
        {
            if let Some(copy) = events.remove(prior) {
                prefer_duplicate(
                    &mut events,
                    TokenEvent {
                        id: key.clone(),
                        ..copy
                    },
                );
            }
            anonymous = None;
        }
        if repeated && id.is_none() {
            id = previous_snapshot_id.clone();
        }
        let delta = previous
            .as_ref()
            .filter(|_| !repeated)
            .and_then(|p| subtract_usage(&current, p));
        let usage = match delta {
            Some(d)
                if d.total != last.total
                    || last.input
                        + last.output
                        + last.reasoning
                        + last.cache_read
                        + last.cache_write
                        != last.total =>
            {
                d
            }
            _ => last,
        };
        let total = current.total;
        previous = Some(current);
        if usage.total == 0 {
            return;
        }
        let key = match id {
            Some(key) => {
                if anonymous.as_ref().is_some_and(|a| a.0 != key) {
                    anonymous = None;
                }
                key
            }
            None => {
                ordinal += 1;
                let key = format!("session:{session}:{timestamp}:{ordinal}:{total}");
                anonymous = Some((key.clone(), last_raw, total_raw));
                key
            }
        };
        previous_snapshot_id = Some(key.clone());
        let mut event = TokenEvent::new(key, timestamp, usage);
        event.model = model;
        event.speed = current_speed;
        prefer_duplicate(&mut events, event);
    })?;
    Ok((
        events
            .into_values()
            .filter(|e| e.timestamp >= since_ms)
            .collect(),
        skipped + invalid_records,
    ))
}

pub fn collect_codex_usage(options: &CollectorOptions) -> Result<AgentUsage> {
    let configured = split_configured_paths(std::env::var("STANDUP_CODEX_DIRS").ok());
    let explicit = !configured.is_empty() || std::env::var_os("CODEX_HOME").is_some();
    let profiles = if configured.is_empty() {
        vec![
            std::env::var_os("CODEX_HOME")
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| options.home_dir.join(".codex")),
        ]
    } else {
        configured
    };
    let since_ms = options.now.timestamp_millis() - 30 * DAY_MS;
    let events = Mutex::new(HashMap::new());
    let warnings = Mutex::new(vec![]);
    let sources = Mutex::new(0);
    unique_paths(profiles).par_iter().for_each(|profile| {
        let roots = [profile.join("sessions"), profile.join("archived_sessions")];
        let recent: Vec<_> = roots.iter().map(|root| find_logs(root)).collect();
        let files: Vec<_> = recent
            .iter()
            .flat_map(|result| result.files.iter().cloned())
            .collect();
        if recent.iter().any(|result| result.readable) {
            *sources.lock().unwrap() += 1;
        } else if explicit {
            warnings.lock().unwrap().push(format!(
                "Codex: missing or unreadable sessions in {}",
                profile.display()
            ));
        }
        for result in recent {
            warnings.lock().unwrap().extend(result.warnings);
        }
        files
            .par_iter()
            .for_each(|path| match read_codex_file(path, since_ms) {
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
                Err(error) => warnings.lock().unwrap().push(format!("Codex: {error}")),
            });
    });
    Ok(summarize_agent(
        "Codex",
        *sources.lock().unwrap(),
        events.into_inner().unwrap().into_values().collect(),
        options.now,
        warnings.into_inner().unwrap(),
        options.pricing.clone(),
    ))
}
