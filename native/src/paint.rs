//! Edge and node outlines as SVG path data, so the TSX canvas draws a whole batch with one
//! `new Path2D(d)` instead of a canvas call per segment, arc and arrow (gpui-graph batches its edges into
//! one path per state the same way). The shapes are `src/geometry.ts`'s `edgeShape`, step for step.

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Pt {
    pub x: f64,
    pub y: f64,
}

const fn pt(x: f64, y: f64) -> Pt {
    Pt { x, y }
}

/// An edge as the engine resolved it.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Edge {
    pub source: u32,
    pub target: u32,
    /// Sideways offset of the curve (parallel edges), 0 for straight.
    pub bend: f64,
    pub self_loop: bool,
    pub loop_index: u32,
}

/// The drawn shape of an edge, as `EdgeShape` in TypeScript.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Shape {
    Line { a: Pt, b: Pt, end_angle: f64 },
    Quad { a: Pt, c: Pt, b: Pt, end_angle: f64 },
    Cubic { a: Pt, c1: Pt, c2: Pt, b: Pt, end_angle: f64 },
}

fn towards(from: Pt, to: Pt, d: f64) -> Pt {
    let (dx, dy) = (to.x - from.x, to.y - from.y);
    let l = dx.hypot(dy);
    let l = if l == 0. { 1e-6 } else { l };
    pt(from.x + dx / l * d, from.y + dy / l * d)
}

/// `edgeShape` of `src/geometry.ts`.
pub fn edge_shape(s: Pt, rs: f64, t: Pt, rt: f64, bend: f64, self_loop: bool, loop_index: u32) -> Shape {
    if self_loop {
        let base = -std::f64::consts::FRAC_PI_2 + loop_index as f64 * 0.9;
        let spread = 0.45;
        let (a0, a1) = (base - spread, base + spread);
        let reach = rs * 3.2 + 18.;
        let a = pt(s.x + a0.cos() * rs, s.y + a0.sin() * rs);
        let b = pt(s.x + a1.cos() * rs, s.y + a1.sin() * rs);
        let c1 = pt(s.x + (a0 - 0.25).cos() * reach, s.y + (a0 - 0.25).sin() * reach);
        let c2 = pt(s.x + (a1 + 0.25).cos() * reach, s.y + (a1 + 0.25).sin() * reach);
        return Shape::Cubic { a, c1, c2, b, end_angle: (b.y - c2.y).atan2(b.x - c2.x) };
    }
    let (dx, dy) = (t.x - s.x, t.y - s.y);
    let len = dx.hypot(dy);
    let len = if len == 0. { 1e-6 } else { len };
    let (ux, uy) = (dx / len, dy / len);
    if bend == 0. {
        let a = pt(s.x + ux * rs, s.y + uy * rs);
        let b = pt(t.x - ux * rt, t.y - uy * rt);
        return Shape::Line { a, b, end_angle: dy.atan2(dx) };
    }
    let (nx, ny) = (-uy, ux);
    let c = pt((s.x + t.x) / 2. + nx * bend * 2., (s.y + t.y) / 2. + ny * bend * 2.);
    let a = towards(s, c, rs);
    let b = towards(t, c, rt);
    Shape::Quad { a, c, b, end_angle: (b.y - c.y).atan2(b.x - c.x) }
}

/// A rectangle in graph coordinates.
#[derive(Clone, Copy, Debug)]
pub struct Rect {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

/// What `trace_edges` needs to know of the view.
#[derive(Clone, Copy, Debug)]
pub struct EdgeStyle {
    /// Graph-space rectangle on screen (with a margin); edges outside it are left out.
    pub view: Rect,
    /// Arrow heads at all (the renderer drops them when too small).
    pub arrows: bool,
    /// Arrow length, in graph units.
    pub arrow_len: f64,
    /// The most decimals a coordinate gets (0 to 2): fewer when zoomed out, where they cannot be seen.
    pub decimals: u32,
}

/// One state's edges: their strokes, and their arrow heads to fill.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct EdgeBatch {
    pub lines: String,
    pub arrows: String,
}

/// The most decimals a coordinate gets: plenty in graph units at any zoom.
pub const MAX_DECIMALS: u32 = 2;

/// `v` with at most `decimals` (0 to 2) decimals, trailing zeros dropped ("12.5", "-3", "0.07"), in
/// `buf`. Written by hand: `fmt` costs several times more, and a frame writes tens of thousands of them.
fn fixed(v: f64, decimals: u32, buf: &mut [u8; 32]) -> &str {
    let decimals = decimals.min(MAX_DECIMALS);
    let scale = 10u64.pow(decimals);
    let scaled = (v * scale as f64).round();
    if !scaled.is_finite() || scaled.abs() >= 1e17 {
        return "0";
    }
    // `round` gives -0 for small negatives, which is not < 0: they print as "0".
    let negative = scaled < 0.;
    let mut n = scaled.abs() as u64;
    let mut end = buf.len();
    // Fraction first (dropping trailing zeros), then the integer part, right to left.
    let mut frac = n % scale;
    n /= scale;
    if frac != 0 {
        let mut digits = decimals;
        while frac % 10 == 0 {
            frac /= 10;
            digits -= 1;
        }
        for _ in 0..digits {
            end -= 1;
            buf[end] = b'0' + (frac % 10) as u8;
            frac /= 10;
        }
        end -= 1;
        buf[end] = b'.';
    }
    loop {
        end -= 1;
        buf[end] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    if negative {
        end -= 1;
        buf[end] = b'-';
    }
    std::str::from_utf8(&buf[end..]).unwrap_or("0")
}

/// Writes SVG path data: commands and their numbers pushed straight onto the string (no `fmt`).
struct PathData<'a> {
    s: &'a mut String,
    decimals: u32,
}

impl PathData<'_> {
    fn num(&mut self, v: f64) {
        let mut buf = [0u8; 32];
        self.s.push_str(fixed(v, self.decimals, &mut buf));
    }

    /// `c` and then `values`, space-separated ("M1 2", "Q1 2 3 4").
    fn cmd(&mut self, c: char, values: &[f64]) {
        self.s.push(c);
        for (j, &v) in values.iter().enumerate() {
            if j > 0 {
                self.s.push(' ');
            }
            self.num(v);
        }
    }
}

/// Whether the edge between (s, rs) and (t, rt) may reach into `v` (`edgeMayTouch` in the engine).
fn may_touch(v: &Rect, s: Pt, rs: f64, t: Pt, rt: f64, e: &Edge) -> bool {
    if !s.x.is_finite() || !s.y.is_finite() || !t.x.is_finite() || !t.y.is_finite() {
        return false;
    }
    let rs = if rs.is_finite() && rs > 0. { rs } else { 0. };
    let rt = if rt.is_finite() && rt > 0. { rt } else { 0. };
    let bend = if e.bend.is_finite() { e.bend } else { 0. };
    let pad = rs.max(rt) + if e.self_loop { rs * 3.2 + 18. } else { bend.abs() * 2. };
    s.x.max(t.x) + pad >= v.x0
        && s.x.min(t.x) - pad <= v.x1
        && s.y.max(t.y) + pad >= v.y0
        && s.y.min(t.y) - pad <= v.y1
}

/// Traces the edges into `batches` batches: `keys[i]` names edge i's batch (`0..batches`), anything
/// else (such as `255`) leaves edge i out. `caps` optionally pre-sizes each batch's `(lines, arrows)`
/// strings from the previous frame.
pub fn trace_edge_batches_with_caps(
    edges: &[Edge],
    keys: &[u8],
    batches: usize,
    x: &[f64],
    y: &[f64],
    r: &[f64],
    style: &EdgeStyle,
    caps: &[(usize, usize)],
) -> Vec<EdgeBatch> {
    let mut out: Vec<EdgeBatch> = (0..batches)
        .map(|b| {
            let (lc, ac) = caps.get(b).copied().unwrap_or((0, 0));
            EdgeBatch { lines: String::with_capacity(lc), arrows: String::with_capacity(ac) }
        })
        .collect();
    if batches == 0 {
        return out;
    }
    let n = x.len().min(y.len()).min(r.len());
    let spread = 0.42f64;
    let arrows = style.arrows && style.arrow_len.is_finite() && style.arrow_len >= 0.;
    for (i, e) in edges.iter().enumerate() {
        let batch_idx = keys.get(i).copied().unwrap_or(u8::MAX) as usize;
        if batch_idx >= batches {
            continue;
        }
        let (si, ti) = (e.source as usize, e.target as usize);
        if si >= n || ti >= n {
            continue;
        }
        let (rs, rt) = (r[si], r[ti]);
        if !rs.is_finite() || !rt.is_finite() || !e.bend.is_finite() {
            continue;
        }
        let (s, t) = (pt(x[si], y[si]), pt(x[ti], y[ti]));
        if !may_touch(&style.view, s, rs, t, rt, e) {
            continue;
        }
        let batch = &mut out[batch_idx];
        let mut lines = PathData { s: &mut batch.lines, decimals: style.decimals };
        let shape = edge_shape(s, rs.max(0.), t, rt.max(0.), e.bend, e.self_loop, e.loop_index);
        let (b, end_angle) = match shape {
            Shape::Line { a, b, end_angle } => {
                // Stop the line under the arrow head, so its butt does not poke through the tip.
                let (mut bx, mut by) = (b.x, b.y);
                if arrows {
                    let back = style.arrow_len * 0.7;
                    bx -= end_angle.cos() * back;
                    by -= end_angle.sin() * back;
                }
                lines.cmd('M', &[a.x, a.y]);
                lines.cmd('L', &[bx, by]);
                (b, end_angle)
            }
            Shape::Quad { a, c, b, end_angle } => {
                lines.cmd('M', &[a.x, a.y]);
                lines.cmd('Q', &[c.x, c.y, b.x, b.y]);
                (b, end_angle)
            }
            Shape::Cubic { a, c1, c2, b, end_angle } => {
                lines.cmd('M', &[a.x, a.y]);
                lines.cmd('C', &[c1.x, c1.y, c2.x, c2.y, b.x, b.y]);
                (b, end_angle)
            }
        };
        if arrows {
            let len = style.arrow_len;
            let mut heads = PathData { s: &mut batch.arrows, decimals: style.decimals };
            heads.cmd('M', &[b.x, b.y]);
            heads.cmd('L', &[b.x - (end_angle - spread).cos() * len, b.y - (end_angle - spread).sin() * len]);
            heads.cmd('L', &[b.x - (end_angle + spread).cos() * len, b.y - (end_angle + spread).sin() * len]);
            heads.s.push('Z');
        }
    }
    out
}

/// Traces the edges into `batches` batches (see `trace_edge_batches_with_caps`).
pub fn trace_edge_batches(
    edges: &[Edge],
    keys: &[u8],
    batches: usize,
    x: &[f64],
    y: &[f64],
    r: &[f64],
    style: &EdgeStyle,
) -> Vec<EdgeBatch> {
    trace_edge_batches_with_caps(edges, keys, batches, x, y, r, style, &[])
}

/// Traces the edges into one batch per state: `states[i]` is 0 (dimmed), 1 (normal) or 2 (highlighted),
/// anything else leaves edge i out (the TypeScript draws those, with their own color or width).
/// `x`, `y`, `r` are the nodes' centers and radii.
pub fn trace_edges(edges: &[Edge], states: &[u8], x: &[f64], y: &[f64], r: &[f64], style: &EdgeStyle) -> [EdgeBatch; 3] {
    trace_edge_batches(edges, states, 3, x, y, r, style).try_into().unwrap()
}

/// Traces the nodes as circles, one path per batch, reading batch keys from `keys` without an
/// intermediate `Vec<u32>`. `caps` optionally pre-sizes each batch's string from the previous frame.
pub fn trace_nodes_iter<I>(
    keys: I,
    batches: usize,
    x: &[f64],
    y: &[f64],
    r: &[f64],
    view: &Rect,
    decimals: u32,
    caps: &[usize],
) -> Vec<String>
where
    I: Iterator<Item = u32>,
{
    let mut out: Vec<String> = (0..batches)
        .map(|b| String::with_capacity(caps.get(b).copied().unwrap_or(0)))
        .collect();
    if batches == 0 {
        return out;
    }
    let n = x.len().min(y.len()).min(r.len());
    let (mut bx0, mut bx1, mut by, mut br) = ([0u8; 32], [0u8; 32], [0u8; 32], [0u8; 32]);
    for (i, key) in keys.take(n).enumerate() {
        let k = key as usize;
        if k >= batches {
            continue;
        }
        let (cx, cy, rr) = (x[i], y[i], r[i]);
        if !cx.is_finite() || !cy.is_finite() || !rr.is_finite() {
            continue;
        }
        if !(cx >= view.x0 && cx <= view.x1 && cy >= view.y0 && cy <= view.y1) {
            continue;
        }
        let rr = rr.max(0.);
        // Each number once, though the circle names most of them twice.
        let (x0, x1) = (fixed(cx + rr, decimals, &mut bx0), fixed(cx - rr, decimals, &mut bx1));
        let (yy, rs) = (fixed(cy, decimals, &mut by), fixed(rr, decimals, &mut br));
        // Two half-circle arcs: SVG has no full-circle command.
        let s = &mut out[k];
        for (c, x) in [('M', x0), ('A', x1), ('A', x0)] {
            s.push(c);
            if c == 'A' {
                s.push_str(rs);
                s.push(' ');
                s.push_str(rs);
                s.push_str(" 0 1 0 ");
            }
            s.push_str(x);
            s.push(' ');
            s.push_str(yy);
        }
        s.push('Z');
    }
    out
}

/// Traces the nodes as circles, one path per batch: `keys[i]` names node i's batch (its color and
/// dimming, as the TypeScript numbered them), `u32::MAX` leaves it out. Off-screen nodes are left out.
/// Coordinates get `decimals` decimals at most.
pub fn trace_nodes(keys: &[u32], batches: usize, x: &[f64], y: &[f64], r: &[f64], view: &Rect, decimals: u32) -> Vec<String> {
    trace_nodes_iter(keys.iter().copied(), batches, x, y, r, view, decimals, &[])
}

#[cfg(test)]
mod tests {
    use super::*;

    const VIEW: Rect = Rect { x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 };

    #[test]
    fn straight_edges_end_on_the_circles_and_stop_under_the_arrow() {
        let edges = [Edge { source: 0, target: 1, ..Edge::default() }];
        let [_, normal, _] = trace_edges(
            &edges,
            &[1],
            &[0., 100.],
            &[0., 0.],
            &[10., 20.],
            &EdgeStyle { view: VIEW, arrows: true, arrow_len: 10., decimals: 2 },
        );
        // From x = 10 (the source's edge) to 80 (the target's) less 7 under the arrow.
        assert_eq!(normal.lines, "M10 0L73 0");
        assert!(normal.arrows.starts_with("M80 0L"), "{}", normal.arrows);
    }

    #[test]
    fn states_split_batches_and_others_are_left_out() {
        let edges = [
            Edge { source: 0, target: 1, ..Edge::default() },
            Edge { source: 1, target: 0, bend: 10., ..Edge::default() },
            Edge { source: 0, target: 0, self_loop: true, ..Edge::default() },
            Edge { source: 0, target: 1, ..Edge::default() },
        ];
        let out = trace_edges(
            &edges,
            &[0, 2, 1, 255],
            &[0., 100.],
            &[0., 0.],
            &[10., 10.],
            &EdgeStyle { view: VIEW, arrows: false, arrow_len: 0., decimals: 2 },
        );
        assert!(out[0].lines.starts_with('M') && !out[0].lines.contains('Q'));
        assert!(out[2].lines.contains('Q'));
        assert!(out[1].lines.contains('C'));
        assert_eq!(out.iter().map(|b| b.lines.matches('M').count()).sum::<usize>(), 3);
        assert!(out.iter().all(|b| b.arrows.is_empty()));
    }

    #[test]
    fn off_screen_edges_and_nodes_are_culled() {
        let view = Rect { x0: 0., y0: 0., x1: 50., y1: 50. };
        let edges = [Edge { source: 0, target: 1, ..Edge::default() }, Edge { source: 2, target: 3, ..Edge::default() }];
        let x = [10., 40., 500., 600.];
        let y = [10., 40., 500., 600.];
        let r = [5.; 4];
        let out = trace_edges(&edges, &[1, 1], &x, &y, &r, &EdgeStyle { view, arrows: false, arrow_len: 0., decimals: 2 });
        assert_eq!(out[1].lines.matches('M').count(), 1);
        let nodes = trace_nodes(&[0, 1, 0, u32::MAX], 2, &x, &y, &r, &view, 2);
        assert_eq!(nodes[0], "M15 10A5 5 0 1 0 5 10A5 5 0 1 0 15 10Z");
        assert_eq!(nodes[1].matches('M').count(), 1);
    }

    #[test]
    fn numbers_have_two_decimals_at_most() {
        let s = |v: f64| fixed(v, 2, &mut [0; 32]).to_string();
        assert_eq!(s(12.5), "12.5");
        assert_eq!(s(-3.), "-3");
        assert_eq!(s(0.07), "0.07");
        assert_eq!(s(-0.07), "-0.07");
        assert_eq!(s(1234.567), "1234.57");
        assert_eq!(s(-0.001), "0");
        assert_eq!(s(0.), "0");
        assert_eq!(s(100.1), "100.1");
        assert_eq!(s(f64::NAN), "0");
        assert_eq!(fixed(1234.567, 5, &mut [0; 32]), "1234.57");
    }

    #[test]
    fn fewer_decimals_round_to_fewer() {
        let s = |v: f64, d: u32| fixed(v, d, &mut [0; 32]).to_string();
        assert_eq!(s(1234.567, 1), "1234.6");
        assert_eq!(s(1234.567, 0), "1235");
        assert_eq!(s(-12.04, 1), "-12");
        assert_eq!(s(-0.4, 0), "0");
        assert_eq!(s(9.96, 1), "10");
        assert_eq!(s(0.5, 1), "0.5");
    }

    #[test]
    fn zoomed_out_paths_are_shorter_and_the_same_shape() {
        let edges = [Edge { source: 0, target: 1, ..Edge::default() }];
        let (x, y, r) = ([0.123, 100.456], [0.789, 50.321], [10.5, 12.25]);
        let at = |decimals| trace_edges(&edges, &[1], &x, &y, &r, &EdgeStyle { view: VIEW, arrows: true, arrow_len: 7., decimals });
        let (fine, coarse) = (at(2), at(0));
        assert!(coarse[1].lines.len() < fine[1].lines.len());
        assert_eq!(coarse[1].lines.matches(' ').count(), fine[1].lines.matches(' ').count());
        assert!(!coarse[1].lines.contains('.') && !coarse[1].arrows.contains('.'));
        let circles = trace_nodes(&[0, 0], 1, &x, &y, &r, &VIEW, 0);
        assert_eq!(circles[0].matches('Z').count(), 2);
        assert!(!circles[0].contains('.'));
    }

    #[test]
    fn shapes_match_the_typescript() {
        // A curve bends to the left of its direction and starts on the circle, towards the control point.
        match edge_shape(pt(0., 0.), 10., pt(100., 0.), 10., 10., false, 0) {
            Shape::Quad { a, c, .. } => {
                assert_eq!(c, pt(50., 20.));
                assert!((a.x.hypot(a.y) - 10.).abs() < 1e-9);
            }
            s => panic!("{s:?}"),
        }
        match edge_shape(pt(0., 0.), 10., pt(0., 0.), 10., 0., true, 0) {
            Shape::Cubic { a, b, .. } => assert!(a.y < 0. && b.y < 0.),
            s => panic!("{s:?}"),
        }
    }

    #[test]
    fn nan_and_infinite_coordinates_are_culled_not_drawn_at_origin() {
        let view = Rect { x0: -100., y0: -100., x1: 100., y1: 100. };
        let edges = [
            Edge { source: 0, target: 1, ..Edge::default() },
            Edge { source: 1, target: 2, ..Edge::default() },
            Edge { source: 2, target: 3, bend: f64::NAN, ..Edge::default() },
        ];
        let x = [f64::NAN, 10., f64::INFINITY, 20.];
        let y = [0., 10., 10., 20.];
        let r = [5., 5., 5., 5.];
        let out = trace_edges(&edges, &[1, 1, 1], &x, &y, &r, &EdgeStyle { view, arrows: true, arrow_len: 8., decimals: 2 });
        assert!(out.iter().all(|b| b.lines.is_empty() && b.arrows.is_empty()), "unexpected paths: {out:?}");

        let nodes = trace_nodes(&[0, 0, 0, 0], 1, &x, &y, &[5., 5., 5., f64::NAN], &view, 2);
        // Only node 1 is finite and in view; nodes 0 (NaN x), 2 (Inf x), 3 (NaN r) are skipped.
        assert_eq!(nodes[0].matches('Z').count(), 1, "got {}", nodes[0]);
        assert!(!nodes[0].contains("M5 0"), "phantom circle at origin: {}", nodes[0]);
    }

    #[test]
    fn trace_edge_batches_splits_arbitrary_batches_and_skips_sentinel() {
        let edges = [
            Edge { source: 0, target: 1, ..Edge::default() },
            Edge { source: 1, target: 2, ..Edge::default() },
            Edge { source: 2, target: 0, bend: 12., ..Edge::default() },
            Edge { source: 0, target: 0, self_loop: true, ..Edge::default() },
            Edge { source: 1, target: 0, ..Edge::default() },
        ];
        let x = [0., 100., 50.];
        let y = [0., 0., 80.];
        let r = [10., 10., 10.];
        let style = EdgeStyle { view: VIEW, arrows: true, arrow_len: 8., decimals: 2 };
        let batches = trace_edge_batches(&edges, &[0, 3, 4, 255, 5], 5, &x, &y, &r, &style);
        assert_eq!(batches.len(), 5);
        assert_eq!(batches[0].lines.matches('M').count(), 1);
        assert_eq!(batches[0].arrows.matches('Z').count(), 1);
        assert!(batches[1].lines.is_empty() && batches[1].arrows.is_empty());
        assert!(batches[2].lines.is_empty() && batches[2].arrows.is_empty());
        assert_eq!(batches[3].lines.matches('M').count(), 1);
        assert!(batches[4].lines.contains('Q'));
        // Edges with key 255 or key == batches (5) are skipped.
        assert_eq!(batches.iter().map(|b| b.lines.matches('M').count()).sum::<usize>(), 3);

        // Matches trace_edges for 3 batches.
        let legacy = trace_edges(&edges, &[0, 1, 2, 255, 3], &x, &y, &r, &style);
        let generic = trace_edge_batches(&edges, &[0, 1, 2, 255, 3], 3, &x, &y, &r, &style);
        assert_eq!(generic.as_slice(), legacy.as_slice());
    }
}
