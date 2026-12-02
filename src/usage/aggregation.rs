use std::{
    collections::{BTreeSet, HashMap},
    sync::Arc,
};

use chrono::{DateTime, Utc};

use crate::{
    pricing::estimate_event_cost,
    types::{AgentUsage, DAY_MS, PricingTable, Speed, TokenEvent, TokenUsage},
};

pub fn numeric(value: Option<u64>) -> u64 {
    value.unwrap_or(0)
}

pub fn subtract_usage(current: &TokenUsage, previous: &TokenUsage) -> Option<TokenUsage> {
    let values = [
        current.input.checked_sub(previous.input)?,
        current.output.checked_sub(previous.output)?,
        current.reasoning.checked_sub(previous.reasoning)?,
        current.cache_read.checked_sub(previous.cache_read)?,
        current.cache_write.checked_sub(previous.cache_write)?,
        current.total.checked_sub(previous.total)?,
    ];
    Some(TokenUsage {
        input: values[0],
        output: values[1],
        reasoning: values[2],
        cache_read: values[3],
        cache_write: values[4],
        total: values[5],
        estimated_cost_usd: 0.0,
        ..Default::default()
    })
}

pub fn summarize_agent(
    agent: &str,
    sources: usize,
    events: Vec<TokenEvent>,
    now: DateTime<Utc>,
    mut warnings: Vec<String>,
    pricing: Option<Arc<PricingTable>>,
) -> AgentUsage {
    let mut last24_hours = TokenUsage::default();
    let mut last7_days = TokenUsage::default();
    let mut last30_days = TokenUsage::default();
    let mut unpriced_models = BTreeSet::new();
    let now_ms = now.timestamp_millis();
    let latest_timestamp = now_ms + 5 * 60 * 1000;

    for event in events {
        if event.timestamp < now_ms - 30 * DAY_MS || event.timestamp > latest_timestamp {
            continue;
        }
        if event.speed == Speed::Unknown
            && event.recorded_cost_usd.is_none()
            && !warnings
                .iter()
                .any(|w| w == "Unknown service tier; cost unavailable")
        {
            warnings.push("Unknown service tier; cost unavailable".into());
        }
        let cost = estimate_event_cost(&event, pricing.as_deref());
        if cost.is_none() {
            unpriced_models.insert(event.model.clone().unwrap_or_else(|| "unknown".to_string()));
        }
        let mut usage = event.usage.clone();
        usage.priced_events = u64::from(cost.is_some());
        usage.estimated_cost_usd = cost.unwrap_or(0.0);
        if cost.is_none() {
            usage
                .unpriced_models
                .insert(event.model.unwrap_or_else(|| "unknown".into()));
        }
        last30_days.add(&usage);
        if event.timestamp >= now_ms - 7 * DAY_MS {
            last7_days.add(&usage);
        }
        if event.timestamp >= now_ms - DAY_MS {
            last24_hours.add(&usage);
        }
    }

    AgentUsage {
        agent: agent.to_string(),
        sources,
        last24_hours,
        last7_days,
        last30_days,
        unpriced_models: unpriced_models.into_iter().collect(),
        warnings,
    }
}

pub fn prefer_duplicate(events: &mut HashMap<String, TokenEvent>, event: TokenEvent) {
    let id = event.id.clone();
    let Some(existing) = events.get(&id) else {
        events.insert(id, event);
        return;
    };
    let mut preferred = event;
    let mut other = existing.clone();
    let rank = |e: &TokenEvent| {
        (
            e.usage.total,
            e.usage.input
                + e.usage.output
                + e.usage.reasoning
                + e.usage.cache_read
                + e.usage.cache_write,
            !e.is_sidechain,
            e.timestamp,
        )
    };
    if rank(&other) > rank(&preferred) {
        std::mem::swap(&mut preferred, &mut other);
    }
    preferred.request_id = preferred.request_id.or(other.request_id);
    preferred.model = preferred.model.or(other.model);
    preferred.recorded_cost_usd = preferred.recorded_cost_usd.or(other.recorded_cost_usd);
    if preferred.speed == Speed::Standard {
        preferred.speed = other.speed;
    }
    preferred.timestamp = preferred.timestamp.min(other.timestamp);
    events.insert(id, preferred);
}
