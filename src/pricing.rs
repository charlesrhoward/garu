use std::{collections::HashMap, fs, path::PathBuf, time::Duration};

use chrono::{DateTime, Utc};
use serde::Deserialize;

use crate::types::{CollectorOptions, PricingRate, PricingTable, Speed, TokenEvent};

const PRICING_URL: &str =
    "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const CACHE_TTL_MS: i64 = 24 * 60 * 60 * 1000;

pub struct PricingResult {
    pub pricing: Option<std::sync::Arc<PricingTable>>,
    pub warnings: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
struct LiteLlmEntry {
    #[serde(flatten)]
    extra: HashMap<String, serde_json::Value>,
    input_cost_per_token: Option<f64>,
    output_cost_per_token: Option<f64>,
    cache_read_input_token_cost: Option<f64>,
    cache_creation_input_token_cost: Option<f64>,
    cache_creation_input_token_cost_above_1hr: Option<f64>,
    input_cost_per_token_above_200k_tokens: Option<f64>,
    output_cost_per_token_above_200k_tokens: Option<f64>,
    cache_read_input_token_cost_above_200k_tokens: Option<f64>,
    cache_creation_input_token_cost_above_200k_tokens: Option<f64>,
    cache_creation_input_token_cost_above_1hr_above_200k_tokens: Option<f64>,
    provider_specific_entry: Option<ProviderSpecificEntry>,
}

#[derive(Deserialize)]
struct ProviderSpecificEntry {
    fast: Option<f64>,
    flex: Option<f64>,
    ultrafast: Option<f64>,
}

fn normalize_rates(
    raw: HashMap<String, serde_json::Value>,
    fetched_at: String,
    warnings: &mut Vec<String>,
) -> PricingTable {
    let mut rates = HashMap::new();
    let mut aliases: HashMap<String, String> = HashMap::new();
    for (model, entry) in raw {
        let entry = match serde_json::from_value::<LiteLlmEntry>(entry) {
            Ok(entry) => entry,
            Err(_) => {
                warnings.push(format!("Pricing: skipped incompatible entry {model}"));
                continue;
            }
        };
        let (Some(input), Some(output)) = (entry.input_cost_per_token, entry.output_cost_per_token)
        else {
            continue;
        };
        let variants: HashMap<_, _> = entry
            .extra
            .into_iter()
            .filter_map(|(key, value)| {
                let value = value.as_f64()?;
                ((key.contains("per_token") || key.contains("input_token_cost"))
                    && ["_priority", "_flex", "_ultrafast", "_tokens"]
                        .iter()
                        .any(|s| key.ends_with(s)))
                .then_some((key, value))
            })
            .collect();
        let mut thresholds: Vec<_> = variants
            .keys()
            .filter_map(|k| {
                let (_, suffix) = k.rsplit_once("_above_")?;
                let (limit, _) = suffix.split_once("_tokens")?;
                if let Some(n) = limit.strip_suffix('k') {
                    n.parse::<u64>().ok()?.checked_mul(1000)
                } else {
                    limit.parse().ok()
                }
            })
            .collect();
        if entry.input_cost_per_token_above_200k_tokens.is_some()
            || entry.output_cost_per_token_above_200k_tokens.is_some()
            || entry
                .cache_read_input_token_cost_above_200k_tokens
                .is_some()
            || entry
                .cache_creation_input_token_cost_above_200k_tokens
                .is_some()
            || entry
                .cache_creation_input_token_cost_above_1hr_above_200k_tokens
                .is_some()
        {
            thresholds.push(200000);
        }
        thresholds.sort_unstable();
        thresholds.dedup();
        let provider = entry.provider_specific_entry;
        rates.insert(
            model.clone(),
            PricingRate {
                variants,
                thresholds,
                input,
                output,
                cache_read: entry.cache_read_input_token_cost,
                cache_write: entry.cache_creation_input_token_cost,
                cache_write1h: entry.cache_creation_input_token_cost_above_1hr,
                long_input: entry.input_cost_per_token_above_200k_tokens,
                long_output: entry.output_cost_per_token_above_200k_tokens,
                long_cache_read: entry.cache_read_input_token_cost_above_200k_tokens,
                long_cache_write: entry.cache_creation_input_token_cost_above_200k_tokens,
                long_cache_write1h: entry
                    .cache_creation_input_token_cost_above_1hr_above_200k_tokens,
                fast_multiplier: provider.as_ref().and_then(|value| value.fast),
                flex_multiplier: provider.as_ref().and_then(|value| value.flex),
                ultrafast_multiplier: provider.as_ref().and_then(|value| value.ultrafast),
            },
        );
        let bare = model.rsplit('/').next().unwrap_or(&model).to_string();
        aliases
            .entry(bare)
            .and_modify(|alias| *alias = String::new())
            .or_insert(model);
    }
    PricingTable {
        source: "LiteLLM".to_string(),
        fetched_at,
        rates,
        aliases,
    }
}

fn read_cache(path: &PathBuf) -> Option<PricingTable> {
    let cache: PricingTable = serde_json::from_str(&fs::read_to_string(path).ok()?).ok()?;
    if cache.fetched_at.is_empty() || cache.rates.is_empty() {
        None
    } else {
        Some(cache)
    }
}

pub fn load_pricing(options: &CollectorOptions) -> PricingResult {
    let cache_path = std::env::var_os("GARU_PRICING_CACHE")
        .map(PathBuf::from)
        .unwrap_or_else(|| options.home_dir.join(".cache/garu/pricing.json"));
    let cached = read_cache(&cache_path);
    let fresh = cached.as_ref().is_some_and(|cache| {
        DateTime::parse_from_rfc3339(&cache.fetched_at)
            .map(|date| {
                (0..CACHE_TTL_MS)
                    .contains(&(options.now.timestamp_millis() - date.timestamp_millis()))
            })
            .unwrap_or(false)
    });
    if fresh || std::env::var("GARU_PRICING_OFFLINE").as_deref() == Ok("1") {
        return PricingResult {
            warnings: if cached.as_ref().is_some_and(|c| {
                DateTime::parse_from_rfc3339(&c.fetched_at).is_ok_and(|d| d > options.now)
            }) {
                vec!["Pricing: cached prices have a future timestamp (offline)".into()]
            } else if cached.is_some() {
                vec![]
            } else {
                vec!["Pricing: no cached model prices available".to_string()]
            },
            pricing: cached.map(std::sync::Arc::new),
        };
    }

    let url = std::env::var("GARU_PRICING_URL").unwrap_or_else(|_| PRICING_URL.to_string());
    let mut warnings = vec![];
    let result = (|| -> anyhow::Result<PricingTable> {
        let raw = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()?
            .get(url)
            .send()?
            .error_for_status()?
            .json::<HashMap<String, serde_json::Value>>()?;
        let pricing = normalize_rates(raw, Utc::now().to_rfc3339(), &mut warnings);
        anyhow::ensure!(!pricing.rates.is_empty(), "no usable model prices");
        let saved = (|| -> anyhow::Result<()> {
            if let Some(parent) = cache_path.parent() {
                fs::create_dir_all(parent)?;
            }
            let file = tempfile::NamedTempFile::new_in(
                cache_path.parent().unwrap_or(std::path::Path::new(".")),
            )?;
            serde_json::to_writer(file.as_file(), &pricing)?;
            file.persist(&cache_path)?;
            Ok(())
        })();
        if let Err(e) = saved {
            warnings.push(format!("Pricing: could not save cache: {e}"));
        }
        Ok(pricing)
    })();

    match result {
        Ok(pricing) => PricingResult {
            pricing: Some(std::sync::Arc::new(pricing)),
            warnings,
        },
        Err(error) => PricingResult {
            warnings: vec![format!(
                "Pricing: {error}{}",
                if cached.is_some() {
                    "; using cached prices"
                } else {
                    ""
                }
            )],
            pricing: cached.map(std::sync::Arc::new),
        },
    }
}

// Fallback for older cached prices, retained from the Bun CLI at fef79f2.
// Explicit LiteLLM tier prices and provider multipliers take precedence.
fn codex_speed_multipliers(model: &str) -> Option<(Option<f64>, Option<f64>, Option<f64>)> {
    match model {
        "gpt-6-astra" | "gpt-6.1-sol" => Some((Some(2.0), Some(0.5), Some(6.0))),
        "gpt-6-sol" | "gpt-6-luna" | "gpt-6.1-terra" | "gpt-5.6-sol" | "gpt-5.6-terra"
        | "gpt-5.6-luna" | "gpt-5.4" => Some((Some(2.0), Some(0.5), None)),
        "gpt-5.5" => Some((Some(2.5), Some(0.5), None)),
        "gpt-5.3-codex" => Some((Some(2.0), None, None)),
        _ => None,
    }
}

fn lookup_rate(table: &PricingTable, model: &str) -> Option<PricingRate> {
    let bare = model.rsplit('/').next().unwrap_or(model);
    table
        .rates
        .get(model)
        .or_else(|| table.rates.get(bare))
        .or_else(|| {
            table
                .aliases
                .get(model)
                .or_else(|| table.aliases.get(bare))
                .filter(|alias| !alias.is_empty())
                .and_then(|alias| table.rates.get(alias))
        })
        .or_else(|| {
            bare.starts_with("gemini-")
                .then(|| format!("gemini/{bare}"))
                .and_then(|key| table.rates.get(&key))
        })
        .cloned()
}

fn strip_effort_suffix(model: &str) -> Option<&str> {
    let bare = model.rsplit('/').next().unwrap_or(model);
    if !(bare.starts_with("gemini-") || bare.starts_with("claude-")) {
        return None;
    }
    ["-none", "-low", "-medium", "-high", "-xhigh", "-max"]
        .into_iter()
        .find_map(|suffix| model.strip_suffix(suffix))
}

fn find_rate(table: &PricingTable, model: &str) -> Option<PricingRate> {
    let bare = model.rsplit('/').next().unwrap_or(model);
    let mut rate = lookup_rate(table, model)
        .or_else(|| strip_effort_suffix(model).and_then(|base| lookup_rate(table, base)))?;
    if let Some((fast, flex, ultrafast)) = codex_speed_multipliers(bare) {
        rate.fast_multiplier = rate.fast_multiplier.or(fast);
        rate.flex_multiplier = rate.flex_multiplier.or(flex);
        rate.ultrafast_multiplier = rate.ultrafast_multiplier.or(ultrafast);
    }
    Some(rate)
}

pub fn estimate_event_cost(event: &TokenEvent, pricing: Option<&PricingTable>) -> Option<f64> {
    if event.recorded_cost_usd.is_some_and(|cost| cost >= 0.0) {
        return event.recorded_cost_usd;
    }
    let model = event.model.as_deref()?;
    if event.usage.total == 0 {
        return None;
    }
    let rate = find_rate(pricing?, model)?;
    let usage = &event.usage;
    let output = usage.output + usage.reasoning;
    let cache_write1h = if event.cache_write_split {
        event.cache_write1h.unwrap_or(0)
    } else {
        0
    };
    let cache_write5m = if event.cache_write_split {
        usage.cache_write.saturating_sub(cache_write1h)
    } else {
        usage.cache_write
    };
    let cache_read_rate = rate.cache_read.unwrap_or(rate.input);
    let cache_write_rate = rate.cache_write.unwrap_or(rate.input);
    let cache_write1h_rate = rate.cache_write1h.unwrap_or(cache_write_rate);
    let context = usage.input + usage.cache_read + usage.cache_write;
    if context + output != usage.total {
        return None;
    }
    let (tier, multiplier) = match event.speed {
        Speed::Standard => ("", 1.0),
        Speed::Fast => ("priority", rate.fast_multiplier.unwrap_or(1.0)),
        Speed::Flex => ("flex", rate.flex_multiplier.unwrap_or(1.0)),
        Speed::Ultrafast => ("ultrafast", rate.ultrafast_multiplier.unwrap_or(1.0)),
        Speed::Unknown => return None,
    };
    let thresholds = if rate.thresholds.is_empty() {
        &[200000][..]
    } else {
        &rate.thresholds
    };
    let suffixes: Vec<_> = thresholds
        .iter()
        .copied()
        .rev()
        .filter(|&n| context > n)
        .map(|n| {
            let suffix = if n % 1000 == 0 {
                format!("_above_{}k_tokens", n / 1000)
            } else {
                format!("_above_{n}_tokens")
            };
            (n, suffix)
        })
        .collect();
    let price = |field: &str, base: f64, legacy: Option<f64>| {
        if !tier.is_empty() {
            // Each service tier can have its own threshold schedule. For example,
            // GPT-5.4 has 272k standard and flex rates, and a flat priority rate.
            if let Some(explicit) = suffixes
                .iter()
                .find_map(|(_, suffix)| rate.variants.get(&format!("{field}{suffix}_{tier}")))
                .or_else(|| rate.variants.get(&format!("{field}_{tier}")))
            {
                return *explicit;
            }
        }
        let standard = suffixes
            .iter()
            .find_map(|(n, suffix)| {
                rate.variants
                    .get(&format!("{field}{suffix}"))
                    .copied()
                    .or(legacy.filter(|_| *n == 200000))
            })
            .unwrap_or(base);
        standard * multiplier
    };
    Some(
        usage.input as f64 * price("input_cost_per_token", rate.input, rate.long_input)
            + output as f64 * price("output_cost_per_token", rate.output, rate.long_output)
            + usage.cache_read as f64
                * price(
                    "cache_read_input_token_cost",
                    cache_read_rate,
                    rate.long_cache_read,
                )
            + cache_write5m as f64
                * price(
                    "cache_creation_input_token_cost",
                    cache_write_rate,
                    rate.long_cache_write,
                )
            + cache_write1h as f64
                * price(
                    "cache_creation_input_token_cost_above_1hr",
                    cache_write1h_rate,
                    rate.long_cache_write1h.or(rate.long_cache_write),
                ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table() -> PricingTable {
        let mut rates = HashMap::new();
        rates.insert(
            "gemini/gemini-4-neon".into(),
            PricingRate {
                input: 3e-6,
                output: 1.5e-5,
                cache_read: Some(1.5e-7),
                ..Default::default()
            },
        );
        rates.insert(
            "vertex_ai/gemini-4-neon".into(),
            PricingRate {
                input: 4e-6,
                output: 2e-5,
                cache_read: Some(2e-7),
                ..Default::default()
            },
        );
        rates.insert(
            "claude-opus-4-6".into(),
            PricingRate {
                input: 5e-6,
                output: 2.5e-5,
                ..Default::default()
            },
        );
        rates.insert(
            "qwen9".into(),
            PricingRate {
                input: 1e-6,
                output: 2e-6,
                ..Default::default()
            },
        );
        let mut aliases = HashMap::new();
        aliases.insert("gemini-4-neon".into(), String::new());
        PricingTable {
            source: "test".into(),
            fetched_at: "2026-12-11T00:00:00Z".into(),
            rates,
            aliases,
        }
    }

    #[test]
    fn resolves_gemini_canonical_and_effort_suffix_rates() {
        let pricing = table();
        let neon = find_rate(&pricing, "gemini-4-neon").expect("canonical gemini rate");
        assert_eq!(neon.input, 3e-6);
        let neon_high =
            find_rate(&pricing, "gemini-4-neon-high").expect("effort-suffixed gemini rate");
        assert_eq!(neon_high.input, 3e-6);
        assert_eq!(neon_high.cache_read, Some(1.5e-7));
        let claude_high =
            find_rate(&pricing, "claude-opus-4-6-high").expect("effort-suffixed claude rate");
        assert_eq!(claude_high.input, 5e-6);
        assert!(find_rate(&pricing, "qwen9-max").is_none());
    }
}
