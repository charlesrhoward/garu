use std::thread;

use anyhow::Result;

use crate::{
    github::collect_github,
    types::{CollectorOptions, DAY_MS, StandupData},
    usage::collect_token_usage,
};

pub fn collect_standup_data(options: &CollectorOptions) -> Result<StandupData> {
    let now = options.now;
    let (github_result, tokens) = thread::scope(|scope| {
        let github = scope.spawn(|| collect_github(options));
        let tokens = collect_token_usage(options);
        (github.join().unwrap(), tokens)
    });
    let tokens = tokens?;
    let mut warnings = tokens.warnings.clone();
    warnings.extend(
        tokens
            .agents
            .iter()
            .flat_map(|agent| agent.warnings.iter().cloned()),
    );
    let github = match github_result {
        Ok(github) => {
            if github.truncated {
                warnings.push("GitHub: 30-day search returned partial results".to_string());
            }
            Some(github)
        }
        Err(error) => {
            warnings.push(format!("GitHub: {error}"));
            None
        }
    };
    Ok(StandupData {
        generated_at: now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        window_start: (now - chrono::Duration::milliseconds(30 * DAY_MS))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        github,
        tokens,
        warnings,
    })
}
