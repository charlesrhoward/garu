mod summary;

use std::{
    io,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use anyhow::Result;
use crossterm::{
    event::{self, Event, KeyCode, KeyEvent, KeyModifiers},
    execute,
    terminal::{EnterAlternateScreen, LeaveAlternateScreen, disable_raw_mode, enable_raw_mode},
};
use ratatui::{
    Frame, Terminal,
    backend::CrosstermBackend,
    layout::{Alignment, Constraint, Layout, Margin, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span},
    widgets::{Block, Padding, Paragraph},
};
use unicode_width::UnicodeWidthStr;

use crate::{
    data::collect_garu_data,
    format::{
        cached_share, format_currency, format_integer, format_local_time, format_tokens, pad_end,
        pad_start,
    },
    loading::{COMPACT_FRAMES, LOOP_DURATION_MS, render_dither_frame},
    types::{CollectorOptions, GaruData, GitHubMetrics, Period, TokenMetrics},
};

const AUTO_REFRESH: Duration = Duration::from_secs(5 * 60);
const BACKGROUND: Color = Color::Rgb(9, 9, 11);
const PANEL: Color = Color::Rgb(16, 16, 18);
const SELECTION: Color = Color::Rgb(29, 40, 24);
const BORDER: Color = Color::Rgb(43, 43, 48);
const TEXT: Color = Color::Rgb(244, 244, 245);
const MUTED: Color = Color::Rgb(161, 161, 170);
const FAINT: Color = Color::Rgb(98, 98, 107);
const ACCENT: Color = Color::Rgb(183, 243, 107);
const WARNING: Color = Color::Rgb(251, 191, 36);

struct TerminalGuard(std::sync::Arc<crate::github::GitHubCommands>);

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        let _ = disable_raw_mode();
        let _ = execute!(io::stdout(), LeaveAlternateScreen);
        self.0.cancel();
    }
}

struct App {
    period: Period,
    compact: bool,
    data: Option<GaruData>,
    last_confirmed_github: Option<GitHubMetrics>,
    busy: bool,
    error: Option<String>,
    started: Instant,
}

impl App {
    fn new(compact: bool) -> Self {
        Self {
            period: Period::default(),
            compact,
            data: None,
            last_confirmed_github: None,
            busy: true,
            error: None,
            started: Instant::now(),
        }
    }

    fn accept_data(&mut self, data: GaruData) {
        if let Some(github) = &data.github {
            if github.totals_exact {
                self.last_confirmed_github = Some(github.clone());
            } else if self
                .last_confirmed_github
                .as_ref()
                .is_some_and(|prev| prev.account != github.account)
            {
                self.last_confirmed_github = None;
            }
        }
        self.data = Some(data);
        self.error = None;
    }

    fn stale_prs(&self) -> bool {
        self.last_confirmed_github.is_some()
            && (self.error.is_some()
                || self
                    .data
                    .as_ref()
                    .and_then(|data| data.github.as_ref())
                    .is_none_or(|github| !github.totals_exact))
    }
}

pub fn run_dashboard(compact: bool) -> Result<()> {
    let options = CollectorOptions::default();
    let _guard = TerminalGuard(options.github_commands.clone());
    execute!(io::stdout(), EnterAlternateScreen)?;
    enable_raw_mode()?;
    let backend = CrosstermBackend::new(io::stdout());
    let mut terminal = Terminal::new(backend)?;
    terminal.clear()?;

    let (sender, receiver) = mpsc::channel();
    spawn_refresh(&sender, &options);
    let mut app = App::new(compact);
    let mut next_refresh = Instant::now() + AUTO_REFRESH;

    loop {
        while let Ok(result) = receiver.try_recv() {
            app.busy = false;
            match result {
                Ok(data) => app.accept_data(data),
                Err(error) => app.error = Some(error.to_string()),
            }
            next_refresh = Instant::now() + AUTO_REFRESH;
        }

        terminal.draw(|frame| render(frame, &app))?;

        let wait = if app.busy {
            Duration::from_millis(80)
        } else {
            next_refresh.saturating_duration_since(Instant::now())
        };
        if event::poll(wait)?
            && let Event::Key(key) = event::read()?
            && !handle_key(key, &mut app, &sender, &options)
        {
            break;
        }
        if !app.busy && Instant::now() >= next_refresh {
            app.busy = true;
            spawn_refresh(&sender, &options);
        }
    }
    Ok(())
}

fn handle_key(
    key: KeyEvent,
    app: &mut App,
    sender: &mpsc::Sender<Result<GaruData>>,
    options: &CollectorOptions,
) -> bool {
    if key.kind != event::KeyEventKind::Press {
        return true;
    }
    match key {
        KeyEvent {
            code: KeyCode::Char('q'),
            ..
        }
        | KeyEvent {
            code: KeyCode::Char('c'),
            modifiers: KeyModifiers::CONTROL,
            ..
        } => return false,
        KeyEvent {
            code: KeyCode::Char('c'),
            ..
        } if full_fits(crossterm::terminal::size().unwrap_or_default()) => {
            app.compact = !app.compact
        }
        KeyEvent {
            code: KeyCode::Char('r'),
            ..
        } => {
            if !app.busy {
                app.busy = true;
                spawn_refresh(sender, options);
            }
        }
        KeyEvent {
            code: KeyCode::Tab | KeyCode::Right,
            ..
        } => app.period = app.period.next(),
        KeyEvent {
            code: KeyCode::Left,
            ..
        } => app.period = app.period.previous(),
        KeyEvent {
            code: KeyCode::Char('1'),
            ..
        } => app.period = Period::Last24Hours,
        KeyEvent {
            code: KeyCode::Char('2'),
            ..
        } => app.period = Period::Last7Days,
        KeyEvent {
            code: KeyCode::Char('3'),
            ..
        } => app.period = Period::Last30Days,
        _ => {}
    }
    true
}

fn spawn_refresh(sender: &mpsc::Sender<Result<GaruData>>, options: &CollectorOptions) {
    let sender = sender.clone();
    let mut options = options.clone();
    options.now = chrono::Utc::now();
    thread::spawn(move || {
        let _ = sender.send(collect_garu_data(&options));
    });
}

fn render(frame: &mut Frame, app: &App) {
    let area = frame.area();
    frame.render_widget(
        Block::default().style(Style::default().bg(BACKGROUND)),
        area,
    );
    let fits = full_fits((area.width, area.height));
    if app.compact || !fits {
        render_compact(frame, area, app, fits);
        return;
    }
    let outer = frame.area().inner(Margin {
        horizontal: 1,
        vertical: 1,
    });
    let [header, periods, summary, content, footer] = Layout::vertical([
        Constraint::Length(2),
        Constraint::Length(1),
        Constraint::Length(if area.height >= 25 { 7 } else { 6 }),
        Constraint::Min(8),
        Constraint::Length(1),
    ])
    .spacing(1)
    .areas(outer);
    render_header(frame, header, app.data.as_ref());
    render_periods(frame, periods, app.period);

    summary::render(frame, summary, app, false);
    let initial_loading = app.busy && app.data.is_none();
    if initial_loading {
        render_loading(frame, content, app.started.elapsed().as_millis());
    } else if let Some(data) = &app.data {
        render_content(frame, content, data, app.period);
    } else {
        let message = app.error.as_deref().unwrap_or("No data available");
        frame.render_widget(
            Paragraph::new(message)
                .style(Style::default().fg(WARNING))
                .alignment(Alignment::Center),
            content,
        );
    }
    render_footer(frame, footer, app);
}

fn full_fits((width, height): (u16, u16)) -> bool {
    width >= 78 && height >= 24
}

fn render_compact(frame: &mut Frame, area: Rect, app: &App, fits: bool) {
    // Reserve chrome only when the four metrics have space of their own.
    let header = u16::from(area.height >= 5);
    let footer = u16::from(area.height >= 6);
    let [title, cards, controls] = Layout::vertical([
        Constraint::Length(header),
        Constraint::Fill(1),
        Constraint::Length(footer),
    ])
    .areas(area);
    let status = if app.busy {
        " · syncing"
    } else if app.error.is_some() {
        " · refresh failed"
    } else if app.data.as_ref().is_some_and(|d| !d.warnings.is_empty()) {
        " · warning"
    } else {
        ""
    };
    frame.render_widget(
        Line::from(vec![
            Span::styled(
                "garu  ",
                Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
            ),
            Span::styled(app.period.label(), Style::default().fg(ACCENT)),
            Span::styled(status, Style::default().fg(MUTED)),
        ]),
        title,
    );
    summary::render(frame, cards, app, true);
    let keys = if fits {
        "c expand · tab period · r refresh · q quit"
    } else {
        "tab period · r refresh · q quit"
    };
    frame.render_widget(Line::styled(keys, Style::default().fg(MUTED)), controls);
}

fn render_header(frame: &mut Frame, area: Rect, data: Option<&GaruData>) {
    let account = data
        .and_then(|data| {
            data.github.as_ref().map(|github| {
                format!(
                    "@{} · {}",
                    github.account,
                    format_local_time(&data.generated_at)
                )
            })
        })
        .unwrap_or_else(|| "GitHub offline · local data".to_string());
    let columns = Layout::horizontal([
        Constraint::Min(24),
        Constraint::Length(account.width() as u16),
    ])
    .split(area);
    let branding = Paragraph::new(vec![
        Line::from(Span::styled(
            "garu",
            Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
        )),
        Line::from(Span::styled(
            "shipping and agent activity",
            Style::default().fg(FAINT),
        )),
    ]);
    frame.render_widget(branding, columns[0]);
    frame.render_widget(
        Paragraph::new(account)
            .style(Style::default().fg(MUTED))
            .alignment(Alignment::Right),
        columns[1],
    );
}

fn render_periods(frame: &mut Frame, area: Rect, selected: Period) {
    let mut spans = vec![];
    for (index, period) in [Period::Last24Hours, Period::Last7Days, Period::Last30Days]
        .into_iter()
        .enumerate()
    {
        let active = period == selected;
        spans.push(Span::styled(
            if active {
                format!("● {}", period.label())
            } else {
                format!("  {}", period.label())
            },
            Style::default()
                .fg(if active { ACCENT } else { MUTED })
                .bg(if active { SELECTION } else { PANEL })
                .add_modifier(if active {
                    Modifier::BOLD
                } else {
                    Modifier::empty()
                }),
        ));
        if index < 2 {
            spans.push(Span::raw(" "));
        }
    }
    spans.push(Span::styled(
        format!("   showing {}", selected.label()),
        Style::default().fg(FAINT),
    ));
    frame.render_widget(Paragraph::new(Line::from(spans)), area);
}

fn render_content(frame: &mut Frame, area: Rect, data: &GaruData, period: Period) {
    let [repositories, agents] =
        Layout::horizontal([Constraint::Percentage(52), Constraint::Min(30)])
            .spacing(1)
            .areas(area);
    render_repositories(frame, repositories, data.github.as_ref(), period);
    render_agents(frame, agents, &data.tokens, period);
}

fn render_repositories(
    frame: &mut Frame,
    area: Rect,
    github: Option<&GitHubMetrics>,
    period: Period,
) {
    let window = github.map(|github| github.window(period));
    let repository_width = ((area.width as f64 - 22.0).floor().max(8.0) as usize).min(38);
    let mut lines = vec![Line::from(Span::styled(
        format!(
            "#  {} {} ACTIVITY",
            pad_end("REPOSITORY", repository_width),
            pad_start("PRS", 4)
        ),
        Style::default().fg(FAINT),
    ))];
    if let Some(window) = window {
        let maximum = window
            .top_repositories
            .first()
            .map(|repository| repository.merged_prs)
            .unwrap_or(0);
        let capacity = usize::from(area.height.saturating_sub(3));
        let visible = if window.top_repositories.len() > capacity {
            capacity.saturating_sub(1)
        } else {
            capacity
        };
        for (index, repository) in window.top_repositories.iter().take(visible).enumerate() {
            lines.push(Line::from(vec![
                Span::styled(format!("{:02} ", index + 1), Style::default().fg(FAINT)),
                Span::styled(
                    pad_end(&repository.name, repository_width),
                    Style::default().fg(if index == 0 { TEXT } else { MUTED }),
                ),
                Span::styled(
                    format!(" {}", pad_start(&format_integer(repository.merged_prs), 4)),
                    Style::default().fg(MUTED),
                ),
                Span::styled(
                    format!(" {}", activity_bar(repository.merged_prs, maximum, 10)),
                    Style::default().fg(ACCENT),
                ),
            ]));
        }
        if visible < window.top_repositories.len() {
            lines.push(Line::raw(format!(
                "+{} more · see --json",
                window.top_repositories.len() - visible
            )));
        }
    }
    if window.is_none_or(|window| window.top_repositories.is_empty()) {
        lines.push(Line::from(Span::styled(
            if window.is_none() {
                "GitHub unavailable"
            } else if github.is_some_and(|github| github.truncated) {
                "Repository breakdown incomplete"
            } else {
                "No merged pull requests in this window."
            },
            Style::default().fg(FAINT),
        )));
    }
    let detail = if github.is_some_and(|github| github.truncated) {
        " · partial"
    } else {
        ""
    };
    let block = panel_block(format!(" Shipping · {}{detail} ", period.label()));
    frame.render_widget(Paragraph::new(lines).block(block), area);
}

fn activity_bar(value: u64, maximum: u64, width: usize) -> String {
    let filled = if value > 0 {
        (((value as f64 / maximum.max(1) as f64) * width as f64).round() as usize)
            .max(1)
            .min(width)
    } else {
        0
    };
    format!("{}{}", "━".repeat(filled), "─".repeat(width - filled))
}

fn cost_text(usage: &crate::types::TokenUsage, currency: fn(f64) -> String) -> String {
    if usage.priced_events == 0 && !usage.unpriced_models.is_empty() {
        return "—".into();
    }
    format!(
        "{}{}",
        currency(usage.estimated_cost_usd),
        if usage.unpriced_models.is_empty() {
            ""
        } else {
            "+"
        }
    )
}

fn render_agents(frame: &mut Frame, area: Rect, tokens: &TokenMetrics, period: Period) {
    let usage = tokens.usage(period);
    let mut rows = vec![["AGENT", "TOTAL", "OUTPUT", "COST", "CACHED"].map(str::to_owned)];
    let mut visible_agents: Vec<_> = tokens.agents.iter().collect();
    // Keep the aggregate visible in short panes. Full detail is always in JSON.
    let capacity = usize::from(area.height.saturating_sub(7)).max(1);
    let hidden = visible_agents.len().saturating_sub(capacity);
    if hidden > 0 {
        visible_agents.sort_by_key(|a| std::cmp::Reverse(a.usage(period).total));
        visible_agents.truncate(capacity);
    }
    for (name, u) in visible_agents
        .iter()
        .map(|a| (&a.agent[..], a.usage(period)))
        .chain(std::iter::once(("Total", usage)))
    {
        rows.push([
            name.into(),
            format_tokens(u.total),
            format_tokens(u.output),
            cost_text(u, format_currency),
            format!("{}%", cached_share(u)),
        ]);
    }
    let widths: [usize; 5] =
        std::array::from_fn(|i| rows.iter().map(|row| row[i].width()).max().unwrap_or(0));
    let inner_width = usize::from(area.width.saturating_sub(4));
    let columns = [
        &[0, 1, 2, 3, 4][..],
        &[0, 1, 2, 3],
        &[0, 1, 3],
        &[0, 1],
        &[0],
    ]
    .into_iter()
    .find(|cols| cols.iter().map(|&i| widths[i]).sum::<usize>() + cols.len() - 1 <= inner_width)
    .unwrap_or(&[0]);
    let mut lines = vec![];
    for (index, row) in rows.iter().enumerate() {
        let mut line = columns
            .iter()
            .map(|&i| {
                if i == 0 {
                    pad_end(&row[i], widths[i])
                } else {
                    pad_start(&row[i], widths[i])
                }
            })
            .collect::<Vec<_>>()
            .join(" ");
        let color = if index == 0 {
            FAINT
        } else if index == rows.len() - 1 {
            lines.push(Line::styled(
                "─".repeat(inner_width),
                Style::default().fg(BORDER),
            ));
            ACCENT
        } else if visible_agents[index - 1].sources == 0
            && visible_agents[index - 1].usage(period).total == 0
        {
            line = format!("{}  no local source", row[0]);
            FAINT
        } else {
            TEXT
        };
        lines.push(Line::styled(line, Style::default().fg(color)));
    }
    lines.push(Line::from(Span::styled(
        format!(
            "{} cached · included in total",
            format_tokens(usage.cache_read + usage.cache_write)
        ),
        Style::default().fg(MUTED),
    )));
    let sources: usize = tokens.agents.iter().map(|agent| agent.sources).sum();
    let pricing_note = tokens
        .pricing_source
        .as_ref()
        .map(|source| format!("{source} estimate"))
        .unwrap_or_else(|| "recorded costs".to_string());
    let unpriced_note = if usage.unpriced_models.is_empty() {
        String::new()
    } else {
        format!(" · {} unpriced", usage.unpriced_models.len())
    };
    lines.push(Line::from(Span::styled(
        format!("{sources} sources · {pricing_note}{unpriced_note}"),
        Style::default().fg(FAINT),
    )));
    let title = if hidden == 0 {
        " Agent tokens ".to_owned()
    } else {
        format!(" Agent tokens · +{hidden} in --json ")
    };
    frame.render_widget(Paragraph::new(lines).block(panel_block(title)), area);
}

fn panel_block(title: impl Into<String>) -> Block<'static> {
    Block::bordered()
        .title(title.into())
        .title_style(Style::default().fg(MUTED))
        .border_style(Style::default().fg(BORDER))
        .style(Style::default().bg(PANEL))
        .padding(Padding::horizontal(1))
}

fn render_loading(frame: &mut Frame, area: Rect, elapsed_ms: u128) {
    let width = (area.width as usize).saturating_sub(12).clamp(24, 72);
    let height = (area.height as usize).saturating_sub(4).clamp(3, 9);
    let phase = elapsed_ms as f64 / LOOP_DURATION_MS as f64 * std::f64::consts::TAU;
    let dot_count = (elapsed_ms / 320) % 4;
    let compact_frame = COMPACT_FRAMES[((elapsed_ms / 120) as usize) % COMPACT_FRAMES.len()];
    let mut lines = vec![
        Line::from(Span::styled("garu   /   sync", Style::default().fg(FAINT))),
        Line::raw(""),
    ];
    lines.extend(
        render_dither_frame(width, height, phase)
            .into_iter()
            .map(|row| Line::from(Span::styled(row, Style::default().fg(ACCENT)))),
    );
    lines.push(Line::from(Span::styled(
        format!(
            "FETCHING DATA{}{}  {compact_frame}",
            ".".repeat(dot_count as usize),
            " ".repeat(3 - dot_count as usize)
        ),
        Style::default().fg(TEXT).add_modifier(Modifier::BOLD),
    )));
    lines.push(Line::from(Span::styled(
        "github + local coding agents",
        Style::default().fg(MUTED),
    )));
    frame.render_widget(Paragraph::new(lines).alignment(Alignment::Center), area);
}

fn render_footer(frame: &mut Frame, area: Rect, app: &App) {
    let compact_frame =
        COMPACT_FRAMES[((app.started.elapsed().as_millis() / 120) as usize) % COMPACT_FRAMES.len()];
    let (status, color) = if app.busy && app.data.is_none() {
        ("q  quit".to_string(), FAINT)
    } else if app.busy {
        (format!("{compact_frame} fetching data"), ACCENT)
    } else if let Some(error) = &app.error {
        (error.clone(), WARNING)
    } else if let Some(data) = &app.data {
        if data.warnings.is_empty() {
            (
                format!("updated {}", format_local_time(&data.generated_at)),
                ACCENT,
            )
        } else {
            (
                format!(
                    "{} warning{} · --json for details",
                    data.warnings.len(),
                    if data.warnings.len() == 1 { "" } else { "s" }
                ),
                WARNING,
            )
        }
    } else {
        ("no data".to_string(), WARNING)
    };
    let columns = Layout::horizontal([
        Constraint::Min(45),
        Constraint::Length(status.width() as u16),
    ])
    .split(area);
    frame.render_widget(
        Paragraph::new("c compact · tab period · r refresh · q quit")
            .style(Style::default().fg(MUTED).bg(PANEL)),
        columns[0],
    );
    frame.render_widget(
        Paragraph::new(status)
            .style(Style::default().fg(color).bg(PANEL))
            .alignment(Alignment::Right),
        columns[1],
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_key_release_does_not_switch_the_period_again() {
        let (sender, _) = mpsc::channel();
        for code in [KeyCode::Tab, KeyCode::Right, KeyCode::Left] {
            let mut app = App::new(false);
            let expected = if code == KeyCode::Left {
                app.period.previous()
            } else {
                app.period.next()
            };
            for kind in [event::KeyEventKind::Press, event::KeyEventKind::Release] {
                handle_key(
                    KeyEvent::new_with_kind(code, KeyModifiers::NONE, kind),
                    &mut app,
                    &sender,
                    &CollectorOptions::default(),
                );
                assert!(app.period == expected);
            }
        }
    }
}
