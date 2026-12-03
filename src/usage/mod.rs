mod aggregation;
mod claude;
mod codex;
mod files;
mod local;
mod opencode;

use std::{collections::BTreeSet, thread};

use anyhow::Result;

use crate::{
    pricing::load_pricing,
    types::{AgentUsage, CollectorOptions, TokenMetrics, TokenUsage},
};
use aggregation::summarize_agent;

pub use aggregation::prefer_duplicate;

pub fn collect_token_usage(options: &CollectorOptions) -> Result<TokenMetrics> {
    let pricing_result = match &options.pricing {
        Some(pricing) => crate::pricing::PricingResult {
            pricing: Some(pricing.clone()),
            warnings: vec![],
        },
        None => load_pricing(options),
    };
    let collector_options = CollectorOptions {
        pricing: pricing_result.pricing.clone(),
        ..options.clone()
    };

    let safe = |name: &str, result: Result<AgentUsage>| {
        result.unwrap_or_else(|err| {
            summarize_agent(
                name,
                0,
                vec![],
                options.now,
                vec![err.to_string()],
                collector_options.pricing.clone(),
            )
        })
    };
    let mut agents = thread::scope(|scope| {
        let codex = scope.spawn(|| codex::collect_codex_usage(&collector_options));
        let mut identities = std::collections::HashSet::new();
        let claude = safe(
            "Claude Code",
            claude::collect_claude_usage(&collector_options, &mut identities),
        );
        let opencode = safe(
            "OpenCode",
            opencode::collect_opencode_usage(&collector_options, &identities),
        );
        vec![claude, safe("Codex", codex.join().unwrap()), opencode]
    });
    agents.extend(local::collect(&collector_options));
    let mut last24_hours = TokenUsage::default();
    let mut last7_days = TokenUsage::default();
    let mut last30_days = TokenUsage::default();
    for agent in &agents {
        last24_hours.add(&agent.last24_hours);
        last7_days.add(&agent.last7_days);
        last30_days.add(&agent.last30_days);
    }
    let unpriced_models = agents
        .iter()
        .flat_map(|agent| agent.unpriced_models.iter().cloned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();

    Ok(TokenMetrics {
        last24_hours,
        last7_days,
        last30_days,
        agents,
        pricing_source: pricing_result
            .pricing
            .as_ref()
            .map(|pricing| pricing.source.clone()),
        unpriced_models,
        warnings: pricing_result.warnings,
    })
}
