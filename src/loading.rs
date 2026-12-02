const BAYER_MATRIX: [[u8; 4]; 4] = [[0, 8, 2, 10], [12, 4, 14, 6], [3, 11, 1, 9], [15, 7, 13, 5]];
const SHADES: [char; 6] = [' ', '·', '░', '▒', '▓', '█'];
pub const COMPACT_FRAMES: [&str; 6] = ["░▒▓", "▒▓█", "▓█▓", "█▓▒", "▓▒░", "▒░▒"];
pub const LOOP_DURATION_MS: u128 = 4_800;

pub fn render_dither_frame(width: usize, height: usize, phase: f64) -> Vec<String> {
    let mut rows = Vec::with_capacity(height);
    for y in 0..height {
        let mut row = String::new();
        let ny = if height == 1 {
            0.0
        } else {
            (y as f64 / (height - 1) as f64) * 2.0 - 1.0
        };
        for x in 0..width {
            let nx = if width == 1 {
                0.0
            } else {
                (x as f64 / (width - 1) as f64) * 2.0 - 1.0
            };
            let wave_center = (nx * 3.2 - phase).sin() * 0.3;
            let carrier = 0.78 + (nx * 13.0 - phase * 2.0 + ny * 5.0).sin() * 0.22;
            let wave = (-(ny - wave_center).abs() * 5.5).exp() * carrier;
            let radius = ((nx * 0.92).powi(2) + (ny * 1.65).powi(2)).sqrt();
            let ring_radius = 0.53 + phase.sin() * 0.06;
            let ring = (-(radius - ring_radius).abs() * 11.0).exp();
            let scan_position = phase.sin() * 0.92;
            let scan = (-(nx - scan_position).abs() * 20.0).exp() * (1.0 - ny.abs() * 0.35);
            let noise_floor = ((nx * 7.0 + ny * 4.0 + phase).sin() + 1.0) * 0.025;
            let intensity = 0.025 + wave * 0.65 + ring * 0.55 + scan * 0.48 + noise_floor;
            let threshold = ((BAYER_MATRIX[y % 4][x % 4] as f64 + 0.5) / 16.0 - 0.5) * 0.32;
            let shade_index =
                ((intensity + threshold).clamp(0.0, 1.0) * SHADES.len() as f64).floor() as usize;
            row.push(SHADES[shade_index.min(SHADES.len() - 1)]);
        }
        rows.push(row);
    }
    rows
}
