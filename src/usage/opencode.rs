use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

use anyhow::Result;
use rusqlite::{Connection, OpenFlags};
use serde::Deserialize;

use super::{
    aggregation::{numeric, summarize_agent},
    files::{split_configured_paths, unique_paths},
    prefer_duplicate,
};
use crate::types::{AgentUsage, CollectorOptions, DAY_MS, TokenEvent, TokenUsage};

#[derive(Deserialize)]
struct OpenCodeTokens {
    total: Option<u64>,
    input: Option<u64>,
    output: Option<u64>,
    reasoning: Option<u64>,
    cache: Option<OpenCodeCache>,
}

#[derive(Deserialize)]
struct OpenCodeCache {
    read: Option<u64>,
    write: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenCodeData {
    role: Option<String>,
    message_id: Option<String>,
    request_id: Option<String>,
    tokens: Option<OpenCodeTokens>,
    #[serde(rename = "modelID")]
    model_id: Option<String>,
    #[serde(rename = "providerID")]
    provider_id: Option<String>,
    model: Option<OpenCodeModel>,
    cost: Option<f64>,
    time: Option<OpenCodeTime>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenCodeModel {
    id: Option<String>,
    #[serde(rename = "modelID")]
    model_id: Option<String>,
    #[serde(rename = "providerID")]
    provider_id: Option<String>,
}

#[derive(Deserialize)]
struct OpenCodeTime {
    created: Option<i64>,
}

fn normalize_usage(tokens: &OpenCodeTokens) -> TokenUsage {
    let input = numeric(tokens.input);
    let output = numeric(tokens.output);
    let reasoning = numeric(tokens.reasoning);
    let cache_read = numeric(tokens.cache.as_ref().and_then(|cache| cache.read));
    let cache_write = numeric(tokens.cache.as_ref().and_then(|cache| cache.write));
    let computed_total = input + output + reasoning + cache_read + cache_write;
    TokenUsage {
        input,
        output,
        reasoning,
        cache_read,
        cache_write,
        total: numeric(tokens.total).max(if numeric(tokens.total) == 0 {
            computed_total
        } else {
            0
        }),
        estimated_cost_usd: 0.0,
        ..Default::default()
    }
}

fn read_database(
    path: &Path,
    since_ms: i64,
    warnings: &mut Vec<String>,
    identities: &HashSet<String>,
) -> Result<Vec<TokenEvent>> {
    let database = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut statement = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")?;
    let existing_tables: std::collections::HashSet<String> = statement
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut events = vec![];
    let mut readable = 0;
    for table in ["message", "session_message"] {
        if !existing_tables.contains(table) {
            continue;
        }
        let result = (|| -> Result<()> {
            let role_filter = if table == "message" {
                "1"
            } else {
                "type IN ('assistant', 'compaction')"
            };
            let sql = format!(
                "SELECT id, time_created, data FROM {table} WHERE ((time_created >= ? AND time_created < 100000000000) OR time_created >= ?) AND {role_filter}"
            );
            let mut statement = database.prepare(&sql)?;
            let rows = statement.query_map([(since_ms + 999) / 1000, since_ms], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?;
            for row in rows {
                let Ok((id, time_created, raw_data)) = row else {
                    warnings.push(format!("OpenCode: skipped unreadable row in {table}"));
                    continue;
                };
                let Ok(data) = serde_json::from_str::<OpenCodeData>(&raw_data) else {
                    warnings.push(format!("OpenCode: skipped invalid row in {table}"));
                    continue;
                };
                if table == "message" && data.role.as_deref() != Some("assistant") {
                    continue;
                }
                let provider = data
                    .model
                    .as_ref()
                    .and_then(|m| m.provider_id.as_deref())
                    .or(data.provider_id.as_deref());
                if provider == Some("claude-agent")
                    && [
                        Some(&id),
                        data.message_id.as_ref(),
                        data.request_id.as_ref(),
                    ]
                    .into_iter()
                    .flatten()
                    .any(|id| identities.contains(id))
                {
                    continue;
                }
                let Some(tokens) = &data.tokens else { continue };
                let usage = normalize_usage(tokens);
                if usage.total == 0 {
                    continue;
                }
                let created = data
                    .time
                    .and_then(|time| time.created)
                    .unwrap_or(time_created);
                let timestamp = if created < 100_000_000_000 {
                    created * 1000
                } else {
                    created
                };
                if timestamp < since_ms {
                    continue;
                }
                let mut event = TokenEvent::new(id, timestamp, usage);
                event.model = data
                    .model
                    .as_ref()
                    .and_then(|m| m.id.clone().or(m.model_id.clone()))
                    .or(data.model_id)
                    .map(|model| match provider {
                        Some(p) if !model.starts_with(&format!("{p}/")) => format!("{p}/{model}"),
                        _ => model,
                    });
                event.recorded_cost_usd = data.cost;
                events.push(event);
            }
            Ok(())
        })();
        match result {
            Ok(()) => readable += 1,
            Err(e) => warnings.push(format!("OpenCode: {table}: {e}")),
        }
    }
    anyhow::ensure!(
        readable > 0,
        "unsupported schema: no readable message table"
    );
    Ok(events)
}

pub fn collect_opencode_usage(
    options: &CollectorOptions,
    identities: &HashSet<String>,
) -> Result<AgentUsage> {
    let configured = split_configured_paths(std::env::var("STANDUP_OPENCODE_DBS").ok());
    let explicit = !configured.is_empty();
    let databases = if configured.is_empty() {
        vec![options.home_dir.join(".local/share/opencode/opencode.db")]
    } else {
        configured
    };
    let mut events = HashMap::new();
    let mut warnings = vec![];
    let mut sources = 0;
    for path in unique_paths(databases) {
        if !path.exists() {
            if explicit {
                warnings.push(format!("OpenCode: missing database {}", path.display()));
            }
            continue;
        }
        match read_database(
            &path,
            options.now.timestamp_millis() - 30 * DAY_MS,
            &mut warnings,
            identities,
        ) {
            Ok(file_events) => {
                sources += 1;
                for event in file_events {
                    prefer_duplicate(&mut events, event);
                }
            }
            Err(error) => warnings.push(format!("OpenCode: {error}")),
        }
    }
    Ok(summarize_agent(
        "OpenCode",
        sources,
        events.into_values().collect(),
        options.now,
        warnings,
        options.pricing.clone(),
    ))
}
