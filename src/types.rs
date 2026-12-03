use std::{collections::HashMap, path::PathBuf, sync::Arc};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

pub const DAY_MS: i64 = 24 * 60 * 60 * 1000;
pub const PERIODS: [(Period, &str, i64); 3] = [
    (Period::Last24Hours, "24 hours", 1),
    (Period::Last7Days, "7 days", 7),
    (Period::Last30Days, "30 days", 30),
];

#[derive(Clone, Copy, Default)]
pub enum Period {
    #[default]
    Last24Hours,
    Last7Days,
    Last30Days,
}

impl Period {
    pub fn next(self) -> Self {
        match self {
            Self::Last24Hours => Self::Last7Days,
            Self::Last7Days => Self::Last30Days,
            Self::Last30Days => Self::Last24Hours,
        }
    }

    pub fn previous(self) -> Self {
        match self {
            Self::Last24Hours => Self::Last30Days,
            Self::Last7Days => Self::Last24Hours,
            Self::Last30Days => Self::Last7Days,
        }
    }

    pub fn label(self) -> &'static str {
        PERIODS
            .iter()
            .find(|(period, _, _)| *period == self)
            .map(|(_, label, _)| *label)
            .unwrap()
    }
}

impl PartialEq for Period {
    fn eq(&self, other: &Self) -> bool {
        std::mem::discriminant(self) == std::mem::discriminant(other)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub reasoning: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total: u64,
    #[serde(rename = "estimatedCostUSD")]
    pub estimated_cost_usd: f64,
    #[serde(default)]
    pub unpriced_models: std::collections::BTreeSet<String>,
    #[serde(default)]
    pub priced_events: u64,
}

impl TokenUsage {
    pub fn add(&mut self, other: &Self) {
        self.unpriced_models
            .extend(other.unpriced_models.iter().cloned());
        self.priced_events += other.priced_events;
        self.input += other.input;
        self.output += other.output;
        self.reasoning += other.reasoning;
        self.cache_read += other.cache_read;
        self.cache_write += other.cache_write;
        self.total += other.total;
        self.estimated_cost_usd += other.estimated_cost_usd;
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingRate {
    #[serde(default)]
    pub variants: HashMap<String, f64>,
    #[serde(default)]
    pub thresholds: Vec<u64>,
    pub input: f64,
    pub output: f64,
    pub cache_read: Option<f64>,
    pub cache_write: Option<f64>,
    pub cache_write1h: Option<f64>,
    pub long_input: Option<f64>,
    pub long_output: Option<f64>,
    pub long_cache_read: Option<f64>,
    pub long_cache_write: Option<f64>,
    pub long_cache_write1h: Option<f64>,
    pub fast_multiplier: Option<f64>,
    pub flex_multiplier: Option<f64>,
    pub ultrafast_multiplier: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PricingTable {
    pub source: String,
    pub fetched_at: String,
    pub rates: HashMap<String, PricingRate>,
    pub aliases: HashMap<String, String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Speed {
    #[default]
    Standard,
    Fast,
    Flex,
    Ultrafast,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug)]
pub struct TokenEvent {
    pub id: String,
    pub timestamp: i64,
    pub usage: TokenUsage,
    pub model: Option<String>,
    pub recorded_cost_usd: Option<f64>,
    pub cache_write1h: Option<u64>,
    pub cache_write_split: bool,
    pub speed: Speed,
    pub request_id: Option<String>,
    pub dedupe_key: Option<String>,
    pub session_id: Option<String>,
    pub is_sidechain: bool,
}

impl TokenEvent {
    pub fn new(id: String, timestamp: i64, usage: TokenUsage) -> Self {
        Self {
            id,
            timestamp,
            usage,
            model: None,
            recorded_cost_usd: None,
            cache_write1h: None,
            cache_write_split: false,
            speed: Speed::Standard,
            request_id: None,
            dedupe_key: None,
            session_id: None,
            is_sidechain: false,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsage {
    pub agent: String,
    pub sources: usize,
    pub last24_hours: TokenUsage,
    pub last7_days: TokenUsage,
    pub last30_days: TokenUsage,
    pub unpriced_models: Vec<String>,
    pub warnings: Vec<String>,
}

impl AgentUsage {
    pub fn usage(&self, period: Period) -> &TokenUsage {
        match period {
            Period::Last24Hours => &self.last24_hours,
            Period::Last7Days => &self.last7_days,
            Period::Last30Days => &self.last30_days,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenMetrics {
    pub last24_hours: TokenUsage,
    pub last7_days: TokenUsage,
    pub last30_days: TokenUsage,
    pub agents: Vec<AgentUsage>,
    pub pricing_source: Option<String>,
    pub unpriced_models: Vec<String>,
    pub warnings: Vec<String>,
}

impl TokenMetrics {
    pub fn usage(&self, period: Period) -> &TokenUsage {
        match period {
            Period::Last24Hours => &self.last24_hours,
            Period::Last7Days => &self.last7_days,
            Period::Last30Days => &self.last30_days,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryShipping {
    pub name: String,
    pub merged_prs: u64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShippingWindow {
    pub merged_prs: u64,
    pub top_repositories: Vec<RepositoryShipping>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubMetrics {
    pub account: String,
    pub last24_hours: ShippingWindow,
    pub last7_days: ShippingWindow,
    pub last30_days: ShippingWindow,
    pub totals_exact: bool,
    pub truncated: bool,
    #[serde(skip)]
    pub partial_reason: Option<String>,
    pub source: String,
}

impl GitHubMetrics {
    pub fn window(&self, period: Period) -> &ShippingWindow {
        match period {
            Period::Last24Hours => &self.last24_hours,
            Period::Last7Days => &self.last7_days,
            Period::Last30Days => &self.last30_days,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GaruData {
    pub generated_at: String,
    pub window_start: String,
    pub github: Option<GitHubMetrics>,
    pub tokens: TokenMetrics,
    pub warnings: Vec<String>,
}

#[derive(Clone)]
pub struct CollectorOptions {
    pub github_commands: Arc<crate::github::GitHubCommands>,
    pub now: DateTime<Utc>,
    pub home_dir: PathBuf,
    pub pricing: Option<Arc<PricingTable>>,
}

impl Default for CollectorOptions {
    fn default() -> Self {
        Self {
            github_commands: Default::default(),
            now: Utc::now(),
            home_dir: std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(".")),
            pricing: None,
        }
    }
}
