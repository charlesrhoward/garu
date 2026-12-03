//! Timestamped request records from locally installed CLI and editor harnesses.
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs::File,
    io::BufReader,
    path::{Path, PathBuf},
};

use anyhow::Result;
use chrono::DateTime;
use glob::{Pattern, glob};
use serde_json::Value;

use super::{aggregation::summarize_agent, files::read_lines, prefer_duplicate};
use crate::types::{AgentUsage, CollectorOptions, DAY_MS, TokenEvent, TokenUsage};

#[derive(Clone, Copy)]
enum Format {
    Pi,
    Gemini,
    Qwen,
    Copilot,
    Editor { gross_input: bool },
}

struct Source {
    name: &'static str,
    format: Format,
    roots: Vec<PathBuf>,
    patterns: &'static [&'static str],
}

fn sources(home: &Path) -> Vec<Source> {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    let editor_roots = |extension: &str| {
        [home.join("Library/Application Support"), config.clone()]
            .into_iter()
            .flat_map(|base| {
                ["Code", "Code - Insiders", "VSCodium", "Cursor"].map(|editor| {
                    base.join(editor)
                        .join("User/globalStorage")
                        .join(extension)
                        .join("tasks")
                })
            })
            .collect::<Vec<_>>()
    };
    let local = |name, format, root, patterns| Source {
        name,
        format,
        roots: vec![home.join(root)],
        patterns,
    };
    let mut sources = vec![
        local(
            "Gemini CLI",
            Format::Gemini,
            ".gemini/tmp",
            &["*/chats/session-*.json", "*/chats/session-*.jsonl"],
        ),
        local(
            "GitHub Copilot CLI",
            Format::Copilot,
            ".copilot/session-state",
            &["*/events.jsonl"],
        ),
        local(
            "OpenClaw",
            Format::Pi,
            ".openclaw/agents",
            &["*/sessions/*.jsonl"],
        ),
        local(
            "Pi",
            Format::Pi,
            ".pi/agent/sessions",
            &["*.jsonl", "*/*.jsonl"],
        ),
        local(
            "Qwen Code",
            Format::Qwen,
            ".qwen/projects",
            &["*/chats/*.jsonl"],
        ),
    ];
    for (name, extension, gross_input) in [
        // Cline normalizes SDK input into disjoint buckets before writing UI messages.
        ("Cline", "saoudrizwan.claude-dev", false),
        ("Roo Code", "rooveterinaryinc.roo-cline", true),
        ("Kilo Code", "kilocode.kilo-code", true),
    ] {
        sources.push(Source {
            name,
            format: Format::Editor { gross_input },
            roots: editor_roots(extension),
            patterns: &["*/ui_messages.json"],
        });
    }
    sources
}

fn timestamp(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        DateTime::parse_from_rfc3339(value.as_str()?)
            .ok()
            .map(|t| t.timestamp_millis())
    })
}

fn number(v: &Value, key: &str) -> u64 {
    // A single turn cannot exceed this bound; reject malformed counters before aggregation.
    v[key]
        .as_u64()
        .filter(|&n| n <= i64::from(i32::MAX) as u64)
        .unwrap_or(0)
}

fn event(
    id: String,
    ts: i64,
    model: &Value,
    cost: Option<f64>,
    mut usage: TokenUsage,
) -> Option<TokenEvent> {
    if usage.total == 0 {
        usage.total =
            usage.input + usage.output + usage.reasoning + usage.cache_read + usage.cache_write;
    }
    if usage.total == 0 {
        return None;
    }
    let mut event = TokenEvent::new(id, ts, usage);
    event.model = model.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    event.recorded_cost_usd = cost.filter(|v| *v >= 0.0);
    Some(event)
}

fn parse_turn(format: Format, v: &Value, path: &Path, index: usize) -> Option<TokenEvent> {
    let kind = v["type"].as_str()?;
    let ts = timestamp(&v["timestamp"]).or_else(|| timestamp(&v["ts"]))?;
    let mut usage = TokenUsage::default();
    match format {
        Format::Pi if kind == "message" && v["message"]["role"] == "assistant" => {
            let m = &v["message"];
            let u = &m["usage"];
            usage.input = number(u, "input");
            usage.output = number(u, "output");
            usage.cache_read = number(u, "cacheRead");
            usage.cache_write = number(u, "cacheWrite");
            usage.total = number(u, "totalTokens");
            let id = format!("pi:{ts}:{}", v["id"].as_str()?);
            event(id, ts, &m["model"], u["cost"]["total"].as_f64(), usage)
        }
        Format::Gemini if kind == "gemini" => {
            let u = &v["tokens"];
            usage.cache_read = number(u, "cached");
            usage.input = number(u, "input").saturating_sub(usage.cache_read) + number(u, "tool");
            usage.output = number(u, "output");
            usage.reasoning = number(u, "thoughts");
            usage.total = number(u, "total");
            event(
                format!("gemini:{}", v["id"].as_str()?),
                ts,
                &v["model"],
                None,
                usage,
            )
        }
        Format::Qwen if kind == "assistant" => {
            let u = &v["usageMetadata"];
            let prompt = number(u, "promptTokenCount");
            let candidates = number(u, "candidatesTokenCount");
            usage.cache_read = number(u, "cachedContentTokenCount");
            usage.input = prompt.saturating_sub(usage.cache_read);
            usage.reasoning = number(u, "thoughtsTokenCount");
            usage.total = number(u, "totalTokenCount");
            usage.output = if usage.total == prompt + candidates
                || (u["totalTokenCount"] == 0 && candidates > 0)
            {
                usage.reasoning = usage.reasoning.min(candidates);
                candidates - usage.reasoning
            } else {
                candidates
            };
            let id = v["uuid"].as_str().map(str::to_owned).unwrap_or_else(|| {
                let session = v["sessionId"]
                    .as_str()
                    .or_else(|| path.file_stem()?.to_str())
                    .unwrap_or("");
                format!("{session}:{ts}:{index}")
            });
            event(format!("qwen:{id}"), ts, &v["model"], None, usage)
        }
        Format::Copilot if kind == "session.usage_record" => {
            let u = &v["data"]["usage"];
            usage.cache_read = number(u, "cacheReadTokens");
            usage.cache_write = number(u, "cacheWriteTokens");
            usage.input =
                number(u, "inputTokens").saturating_sub(usage.cache_read + usage.cache_write);
            let output = number(u, "outputTokens");
            usage.reasoning = number(u, "reasoningTokens").min(output);
            usage.output = output - usage.reasoning;
            // Copilot's cost field is a quota multiplier, not a dollar amount.
            event(
                format!("copilot:{}", v["id"].as_str()?),
                ts,
                &u["model"],
                None,
                usage,
            )
        }
        Format::Editor { gross_input } if kind == "say" && v["say"] == "api_req_started" => {
            let u: Value = serde_json::from_str(v["text"].as_str()?).ok()?;
            usage.cache_read = number(&u, "cacheReads");
            usage.cache_write = number(&u, "cacheWrites");
            usage.input = number(&u, "tokensIn");
            if gross_input {
                usage.input = usage
                    .input
                    .saturating_sub(usage.cache_read + usage.cache_write);
            }
            usage.output = number(&u, "tokensOut");
            let task = path.parent()?.file_name()?.to_str()?;
            event(
                format!("editor:{task}:{ts}"),
                ts,
                &v["modelInfo"]["modelId"],
                u["cost"].as_f64(),
                usage,
            )
        }
        _ => None,
    }
}

fn read_file(format: Format, path: &Path, mut emit: impl FnMut(TokenEvent)) -> Result<usize> {
    let mut index = 0;
    let mut record = |v: &Value| {
        index += 1;
        if let Some(e) = parse_turn(format, v, path, index) {
            emit(e);
        }
    };
    let mut visit = |v: &Value| {
        let messages = match format {
            Format::Gemini => v
                .pointer("/$set/messages")
                .or_else(|| v.get("messages"))
                .and_then(Value::as_array),
            Format::Editor { .. } => v.as_array(),
            _ => None,
        };
        if let Some(messages) = messages {
            messages.iter().for_each(&mut record);
        } else {
            record(v);
        }
    };
    if path.extension().is_some_and(|ext| ext == "jsonl") {
        let mut invalid = 0;
        let skipped = read_lines(path, |line| {
            if line.trim().is_empty() {
                return;
            }
            match serde_json::from_str(line) {
                Ok(value) => visit(&value),
                Err(_) => invalid += 1,
            }
        })?;
        Ok(invalid + skipped)
    } else {
        visit(&serde_json::from_reader(BufReader::new(File::open(path)?))?);
        Ok(0)
    }
}

pub fn collect(options: &CollectorOptions) -> Vec<AgentUsage> {
    let mut agents = Vec::new();
    let mut seen = HashSet::new();
    let earliest = options.now.timestamp_millis() - 30 * DAY_MS;
    for source in sources(&options.home_dir) {
        let mut warnings = vec![];
        let mut events = HashMap::new();
        let mut count = 0;
        for root in source.roots {
            let mut files = BTreeSet::new();
            for pattern in source.patterns {
                let pattern = format!("{}/{pattern}", Pattern::escape(&root.to_string_lossy()));
                for entry in glob(&pattern).expect("literal root and fixed glob") {
                    match entry {
                        Ok(path) if path.is_file() => {
                            files.insert(path);
                        }
                        Err(e) => warnings.push(e.to_string()),
                        _ => (),
                    }
                }
            }
            let mut readable = false;
            for path in files {
                let result = read_file(source.format, &path, |e| {
                    if e.timestamp >= earliest && !seen.contains(&e.id) {
                        prefer_duplicate(&mut events, e);
                    }
                });
                match result {
                    Ok(n) => {
                        readable = true;
                        if n > 0 {
                            warnings.push(format!(
                                "Skipped {n} malformed records in {}",
                                path.display()
                            ));
                        }
                    }
                    Err(e) => warnings.push(format!("Cannot read {}: {e}", path.display())),
                }
            }
            count += usize::from(readable);
        }
        if count > 0 || !warnings.is_empty() {
            // OpenClaw can mirror Pi turns. The other tools own independent ID namespaces.
            if matches!(source.format, Format::Pi) {
                seen.extend(events.keys().cloned());
            }
            agents.push(summarize_agent(
                source.name,
                count,
                events.into_values().collect(),
                options.now,
                warnings,
                options.pricing.clone(),
            ));
        }
    }
    agents
}
