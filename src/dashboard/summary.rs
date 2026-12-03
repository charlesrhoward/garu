use super::*;

const LABELS: [&str; 4] = [
    "PRs merged",
    "Total tokens",
    "Output tokens",
    "Estimated cost",
];
const SHORT_LABELS: [&str; 4] = ["PRs", "Tokens", "Output", "Est $"];

fn card_currency(usd: f64) -> String {
    if usd < 1_000.0 {
        return format_currency(usd);
    }
    let mut amount = usd / 1_000.0;
    let mut unit = "k";
    for next in ["m", "b", "t"] {
        if amount < 999.95 {
            break;
        }
        amount /= 1_000.0;
        unit = next;
    }
    let number = format!("{amount:.1}");
    format!("${}{unit}", number.trim_end_matches(".0"))
}

fn token_card(count: u64) -> String {
    match count {
        1 => "1 token".into(),
        0..=999 => format!("{count} tokens"),
        _ => format_tokens(count),
    }
}

fn values(app: &App) -> [String; 4] {
    let Some(data) = &app.data else {
        return std::array::from_fn(|_| "—".to_owned());
    };
    let usage = data.tokens.usage(app.period);
    let prs = app
        .last_confirmed_github
        .as_ref()
        .or(data.github.as_ref())
        .map(|github| {
            let count = github.window(app.period).merged_prs;
            let unit = if count == 1 { "PR" } else { "PRs" };
            let status = if app.stale_prs() {
                " (stale)"
            } else if !github.totals_exact {
                " (partial)"
            } else {
                ""
            };
            format!("{} {unit}{status}", format_integer(count))
        })
        .unwrap_or_else(|| "—".into());
    [
        prs,
        token_card(usage.total),
        token_card(usage.output),
        cost_text(usage, card_currency),
    ]
}

pub(super) fn render(frame: &mut Frame, area: Rect, app: &App, compact: bool) {
    let values = values(app);
    let columns = if area.width >= 76 { 4 } else { 2 };
    let rows = 4 / columns;
    if area.width >= 36 && area.height >= 4 * rows {
        let gutter = u16::from(rows > 1 && area.height > 4 * rows);
        let height = ((area.height - gutter) / rows).min(if compact { 6 } else { 7 });
        for (row, group) in values.chunks(columns as usize).enumerate() {
            let row_area = Rect::new(
                area.x,
                area.y + row as u16 * (height + gutter),
                area.width,
                height,
            );
            let cells = Layout::horizontal(vec![Constraint::Fill(1); group.len()])
                .spacing(1)
                .split(row_area);
            for (col, value) in group.iter().enumerate() {
                draw_card(frame, cells[col], row * group.len() + col, value, compact);
            }
        }
        return;
    }

    // In a short pane, spend the available cells on readable values first.
    let cols = if area.height >= 4 {
        1
    } else if area.height >= 2 {
        2
    } else {
        4
    };
    // A clipped suffix can turn millions of tokens into a single-digit reading.
    if values
        .iter()
        .any(|value| value.width() > area.width as usize / cols)
    {
        frame.render_widget(Line::styled("Widen pane", Style::default().fg(MUTED)), area);
        return;
    }
    for (row, group) in values.chunks(cols).enumerate() {
        if row as u16 >= area.height {
            break;
        }
        let row_area = Rect::new(area.x, area.y + row as u16, area.width, 1);
        let cells = Layout::horizontal(vec![Constraint::Fill(1); cols]).split(row_area);
        for (col, value) in group.iter().enumerate() {
            let i = row * cols + col;
            let width = cells[col].width as usize;
            let label = if LABELS[i].len() + value.width() < width {
                LABELS[i]
            } else if SHORT_LABELS[i].len() + value.width() < width {
                SHORT_LABELS[i]
            } else {
                ""
            };
            let label_width = width.saturating_sub(value.width()).min(15);
            let line = Line::from(vec![
                Span::styled(format!("{label:<label_width$}"), Style::default().fg(MUTED)),
                Span::styled(value.as_str(), value_style(i)),
            ]);
            frame.render_widget(line, cells[col]);
        }
    }
}

fn value_style(index: usize) -> Style {
    Style::default()
        .fg(if index == 0 { ACCENT } else { TEXT })
        .add_modifier(Modifier::BOLD)
}

fn draw_card(frame: &mut Frame, area: Rect, index: usize, value: &str, compact: bool) {
    frame.render_widget(Block::default().style(Style::default().bg(PANEL)), area);
    let inner = area.inner(Margin {
        horizontal: 1,
        vertical: 0,
    });
    let gap = u16::from(!compact && inner.height > 4);
    let top = inner.y + (inner.height - 4 - gap) / 2;
    let label = if LABELS[index].len() <= usize::from(inner.width) {
        LABELS[index]
    } else {
        SHORT_LABELS[index]
    };
    frame.render_widget(
        Line::styled(label, Style::default().fg(MUTED)),
        Rect::new(inner.x, top, inner.width, 1),
    );

    let number = Rect::new(inner.x, top + 1 + gap, inner.width, 3);
    let digits_and_unit = value.trim_start_matches('$');
    let prefix = &value[..value.len() - digits_and_unit.len()];
    let digits = digits_and_unit.trim_end_matches(|c: char| !(c.is_ascii_digit() || c == '—'));
    let suffix = digits_and_unit[digits.len()..].trim_start();
    let unit_style = Style::default().fg(MUTED);
    let mut lines = large_digits(digits);
    if digits.contains(',') && lines[0].width() + suffix.len() > usize::from(number.width) {
        lines = large_digits(&digits.replace(',', ""));
    }
    let ink_width = lines[0].width() + prefix.len() + suffix.len();
    if ink_width > usize::from(number.width) {
        let line = Line::from(vec![
            Span::styled(prefix, unit_style),
            Span::styled(digits, value_style(index)),
            Span::styled(&digits_and_unit[digits.len()..], unit_style),
        ]);
        let line = if line.width() > usize::from(number.width) {
            Line::styled("Widen pane", unit_style)
        } else {
            line
        };
        frame.render_widget(line, Rect::new(number.x, number.y + 2, number.width, 1));
        return;
    }
    let gap = if ink_width + usize::from(!prefix.is_empty()) + usize::from(!suffix.is_empty())
        <= usize::from(number.width)
    {
        " "
    } else {
        ""
    };
    let rendered: Vec<_> = lines
        .into_iter()
        .enumerate()
        .map(|(row, digits)| {
            let mut line = Line::default();
            if !prefix.is_empty() {
                line.push_span(Span::styled(
                    if row == 2 { prefix } else { " " },
                    unit_style,
                ));
                line.push_span(gap);
            }
            line.push_span(Span::styled(digits, value_style(index)));
            if row == 2 && !suffix.is_empty() {
                line.push_span(gap);
                line.push_span(Span::styled(suffix, unit_style));
            }
            line
        })
        .collect();
    frame.render_widget(Paragraph::new(rendered), number);
}

// Five pixel rows are packed into three terminal rows using Unicode block elements.
// Each bit in a glyph row represents one pixel, starting with the high bit on the left.
fn glyph(ch: char) -> Option<(usize, [u8; 5])> {
    Some(match ch {
        '0' => (3, [7, 5, 5, 5, 7]),
        '1' => (3, [2, 6, 2, 2, 7]),
        '2' => (3, [7, 1, 7, 4, 7]),
        '3' => (3, [7, 1, 7, 1, 7]),
        '4' => (3, [5, 5, 7, 1, 1]),
        '5' => (3, [7, 4, 7, 1, 7]),
        '6' => (3, [7, 4, 7, 5, 7]),
        '7' => (3, [7, 1, 2, 2, 2]),
        '8' => (3, [7, 5, 7, 5, 7]),
        '9' => (3, [7, 5, 7, 1, 7]),
        ',' => (2, [0, 0, 0, 1, 2]),
        '.' => (1, [0, 0, 0, 0, 1]),
        '—' => (3, [0, 0, 7, 0, 0]),
        _ => return None,
    })
}

fn large_digits(value: &str) -> [String; 3] {
    let mut lines = [String::new(), String::new(), String::new()];
    for (index, ch) in value.chars().enumerate() {
        let Some((width, rows)) = glyph(ch) else {
            // Keep an unexpected formatter character readable at the baseline.
            for (y, line) in lines.iter_mut().enumerate() {
                line.push(if y == 2 { ch } else { ' ' });
            }
            continue;
        };
        for (y, line) in lines.iter_mut().enumerate() {
            if index > 0 {
                line.push(' ');
            }
            let top = rows[2 * y];
            let bottom = rows.get(2 * y + 1).copied().unwrap_or(0);
            for x in (0..width).rev() {
                let bits = ((top >> x) & 1) | (((bottom >> x) & 1) << 1);
                line.push([' ', '▀', '▄', '█'][usize::from(bits)]);
            }
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;

    #[test]
    fn amounts_use_the_same_digits_and_keep_small_units_on_the_baseline() {
        let mut terminal = Terminal::new(TestBackend::new(22, 7)).unwrap();
        for (value, digits, prefix, suffix) in [
            ("127 PRs", "127", "", "PRs"),
            ("0 tokens", "0", "", "tokens"),
            ("5.3b", "5.3", "", "b"),
            ("16.7m", "16.7", "", "m"),
            ("$2.7k+", "2.7", "$", "k+"),
        ] {
            for compact in [false, true] {
                terminal
                    .draw(|f| draw_card(f, f.area(), 0, value, compact))
                    .unwrap();
                let buf = terminal.backend().buffer();
                let row = |y| (0..22).map(|x| buf[(x, y)].symbol()).collect::<String>();
                let label_y = 1;
                let digits_y = if compact { 2 } else { 3 };
                assert!(row(label_y).contains("PRs merged"));
                if !compact {
                    assert!(row(2).trim().is_empty());
                }
                for (i, line) in large_digits(digits).iter().enumerate() {
                    assert!(row(digits_y + i as u16).contains(line));
                }
                let baseline = row(digits_y + 2);
                assert!(baseline.trim_start().starts_with(prefix));
                assert!(baseline.trim_end().ends_with(suffix));
                for unit in prefix.chars().chain(suffix.chars()) {
                    let x = baseline.chars().position(|c| c == unit).unwrap();
                    assert_eq!(buf[(x as u16, digits_y + 2)].fg, MUTED);
                }
                assert_eq!(buf[(0, 0)].bg, PANEL);
                assert_eq!(buf[(0, 0)].symbol(), " ");
            }
        }
    }

    #[test]
    fn abbreviated_card_cost_keeps_the_table_precision_available() {
        assert_eq!(card_currency(9.0), "$9.00");
        assert_eq!(card_currency(2696.0), "$2.7k");
        let mut usage = crate::types::TokenUsage::default();
        usage.unpriced_models.insert("unknown".into());
        assert_eq!(cost_text(&usage, card_currency), "—");
        usage.estimated_cost_usd = 2696.0;
        usage.priced_events = 1;
        assert_eq!(cost_text(&usage, card_currency), "$2.7k+");
        assert_eq!(cost_text(&usage, format_currency), "$2,696+");
        assert_eq!(card_currency(999_960.0), "$1m");
    }
}
