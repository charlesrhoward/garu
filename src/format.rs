use chrono::{DateTime, Local};
use unicode_width::UnicodeWidthStr;

use crate::types::TokenUsage;

pub fn format_tokens(value: u64) -> String {
    let (scaled, suffix) = match value {
        0..=999 => return value.to_string(),
        1_000..=999_999 => (value as f64 / 1_000.0, "k"),
        1_000_000..=999_999_999 => (value as f64 / 1_000_000.0, "m"),
        1_000_000_000..=999_999_999_999 => (value as f64 / 1_000_000_000.0, "b"),
        _ => (value as f64 / 1_000_000_000_000.0, "t"),
    };
    let rounded = (scaled * 10.0).round() / 10.0;
    if rounded.fract() == 0.0 {
        format!("{rounded:.0}{suffix}")
    } else {
        format!("{rounded:.1}{suffix}")
    }
}

pub fn format_integer(value: u64) -> String {
    let digits = value.to_string();
    let mut result = String::new();
    for (index, character) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            result.push(',');
        }
        result.push(character);
    }
    result
}

pub fn format_currency(value: f64) -> String {
    if value >= 1_000.0 {
        format!("${}", format_integer(value.round() as u64))
    } else if value >= 100.0 {
        format!("${value:.0}")
    } else if value >= 10.0 {
        format!("${value:.1}")
    } else {
        format!("${value:.2}")
    }
}

pub fn format_local_time(iso: &str) -> String {
    DateTime::parse_from_rfc3339(iso)
        .map(|date| {
            date.with_timezone(&Local)
                .format("%b %-d, %-I:%M %p")
                .to_string()
        })
        .unwrap_or_else(|_| iso.to_string())
}

pub fn cached_share(usage: &TokenUsage) -> u64 {
    if usage.total == 0 {
        0
    } else {
        (((usage.cache_read + usage.cache_write) as f64 / usage.total as f64) * 100.0).round()
            as u64
    }
}

pub fn truncate(value: &str, width: usize) -> String {
    if value.width() <= width {
        return value.to_string();
    }
    if width <= 1 {
        return "…".to_string();
    }
    let mut result = String::new();
    for character in value.chars() {
        let next = format!("{result}{character}");
        if next.width() >= width {
            break;
        }
        result = next;
    }
    result.push('…');
    result
}

pub fn pad_end(value: &str, width: usize) -> String {
    let truncated = truncate(value, width);
    format!(
        "{truncated}{}",
        " ".repeat(width.saturating_sub(truncated.width()))
    )
}

pub fn pad_start(value: &str, width: usize) -> String {
    format!("{}{value}", " ".repeat(width.saturating_sub(value.width())))
}
