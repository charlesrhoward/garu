use std::thread;

use anyhow::Result;

use crate::{
    github::collect_github,
    types::{CollectorOptions, DAY_MS, GaruData},
    usage::collect_token_usage,
};

pub fn collect_garu_data(options: &CollectorOptions) -> Result<GaruData> {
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
            if let Some(reason) = &github.partial_reason {
                warnings.push(format!(
                    "GitHub: PR totals and repository breakdown are partial ({reason})"
                ));
            }
            Some(github)
        }
        Err(error) => {
            warnings.push(format!("GitHub: {error}"));
            None
        }
    };
    Ok(GaruData {
        generated_at: now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        window_start: (now - chrono::Duration::milliseconds(30 * DAY_MS))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        github,
        tokens,
        warnings,
    })
}
