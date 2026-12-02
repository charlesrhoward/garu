use super::*;

const LABELS: [&str; 4] = [
    "PRs merged",
    "Total tokens",
    "Output tokens",
    "Estimated cost",
];
const SHORT_LABELS: [&str; 4] = ["PRs", "Tokens", "Output", "Est $"];
const CARD_HEIGHT: u16 = 6;

fn values(data: Option<&GaruData>, period: Period) -> [String; 4] {
    let Some(data) = data else {
        return std::array::from_fn(|_| "—".to_owned());
    };
    let usage = data.tokens.usage(period);
    [
        data.github
            .as_ref()
            .map(|g| format_integer(g.window(period).merged_prs))
            .unwrap_or_else(|| "—".into()),
        format_tokens(usage.total),
        format_tokens(usage.output),
        cost_text(usage),
    ]
}

pub(super) fn render(frame: &mut Frame, area: Rect, app: &App) {
    let values = values(app.data.as_ref(), app.period);
    let columns = if area.width >= 76 { 4 } else { 2 };
    let rows = 4 / columns;
    let framed = area.height >= CARD_HEIGHT * rows;
    if area.width >= 36 && area.height >= 4 * rows {
        let height = if framed { CARD_HEIGHT } else { 4 };
        for (row, group) in values.chunks(columns as usize).enumerate() {
            let row_area = Rect::new(area.x, area.y + row as u16 * height, area.width, height);
            let cells = Layout::horizontal(vec![Constraint::Fill(1); group.len()])
                .spacing(1)
                .split(row_area);
            for (col, value) in group.iter().enumerate() {
                draw_card(frame, cells[col], row * group.len() + col, value, framed);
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

fn draw_card(frame: &mut Frame, area: Rect, index: usize, value: &str, framed: bool) {
    let block = Block::bordered()
        .border_type(BorderType::Rounded)
        .border_style(Style::default().fg(BORDER))
        .style(Style::default().bg(PANEL))
        .padding(Padding::horizontal(1));
    let inner = if framed {
        let inner = block.inner(area);
        frame.render_widget(block, area);
        inner
    } else {
        area
    };
    let label = if LABELS[index].len() <= usize::from(inner.width) {
        LABELS[index]
    } else {
        SHORT_LABELS[index]
    };
    frame.render_widget(Line::styled(label, Style::default().fg(MUTED)), inner);
    let number = Rect::new(inner.x, inner.y + 1, inner.width, 3);
    if let Some(lines) = large_value(value, inner.width) {
        frame.render_widget(
            Paragraph::new(lines.join("\n")).style(value_style(index)),
            number,
        );
    } else {
        frame.render_widget(Line::styled(value, value_style(index)), number);
    }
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
        '$' => (5, [14, 20, 14, 5, 14]),
        ',' => (2, [0, 0, 0, 1, 2]),
        '.' => (1, [0, 0, 0, 0, 1]),
        '+' => (3, [0, 2, 7, 2, 0]),
        '—' => (3, [0, 0, 7, 0, 0]),
        'k' => (3, [4, 5, 6, 5, 5]),
        'm' => (5, [0, 0, 31, 21, 21]),
        'b' => (3, [4, 4, 7, 5, 7]),
        't' => (3, [2, 7, 2, 2, 3]),
        _ => return None,
    })
}

fn large_value(value: &str, width: u16) -> Option<[String; 3]> {
    let mut pixels = Vec::new();
    for ch in value.chars() {
        let (w, rows) = glyph(ch)?;
        if !pixels.is_empty() {
            pixels.push([false; 5]);
        }
        for x in (0..w).rev() {
            pixels.push(rows.map(|row| row & (1 << x) != 0));
        }
    }
    let step = if pixels.len() <= width.into() { 1 } else { 2 };
    if pixels.len().div_ceil(step) > width.into() {
        return None;
    }
    let blocks = [
        ' ', '▘', '▝', '▀', '▖', '▌', '▞', '▛', '▗', '▚', '▐', '▜', '▄', '▙', '▟', '█',
    ];
    Some(std::array::from_fn(|y| {
        pixels
            .chunks(step)
            .map(|chunk| {
                let left = chunk[0];
                let right = if step == 1 {
                    left
                } else {
                    chunk.get(1).copied().unwrap_or_default()
                };
                let top = 2 * y;
                let bottom = top + 1;
                let mask = usize::from(left[top])
                    | (usize::from(right[top]) << 1)
                    | (usize::from(*left.get(bottom).unwrap_or(&false)) << 2)
                    | (usize::from(*right.get(bottom).unwrap_or(&false)) << 3);
                blocks[mask]
            })
            .collect()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_values_fit_narrow_cards_with_units_and_partial_costs() {
        for value in ["800", "52.5b", "183.1m", "$25,842+", "1.2k", "3t", "—"] {
            let lines = large_value(value, 19).unwrap();
            assert!(lines.iter().all(|line| line.width() <= 19));
        }
        assert_ne!(large_value("$25,842+", 19), large_value("$25,842", 19));
        assert!(large_value("$25,842+", 5).is_none());
    }
}
