//! nsh-graph's native part (`nsh-graph/native`): the force layout and painting in Rust.
//!
//! An app that adds the nsh-graph nshm (`nsh add nsh-graph`) imports it and hands it to nsh-graph once:
//!
//! ```ts
//! import * as native from "nsh-graph/native";
//! import { setNativeBackend } from "nsh-graph";
//! setNativeBackend(native);
//! ```
//!
//! From then on `ForceSimulation` ticks here instead of in TypeScript. On QuickJS (every NSH platform but
//! the web) that is the difference between a 1500-node layout moving at a few frames a second and at the
//! display's rate. Data crosses as native-endian `f64` / `u32` / `i32` typed-array buffers in `Uint8Array`s,
//! one copy each way per call.

use nsh_core::prelude::*;

pub mod paint;
pub mod sim;

use paint::{Edge, EdgeStyle, Rect};
use sim::{Config, Nodes, Simulation};

#[native_module("nsh-graph/native")]
fn native(registry: &mut Registry) {
    registry.class::<ForceLayout>();
    registry.class::<GraphPainter>();
}

/// Upper bound on node counts accepted across FFI (prevents OOM aborts from `Infinity` / garbage).
const MAX_NODES: usize = 10_000_000;
/// Upper bound on node batch counts in `trace_nodes`.
const MAX_NODE_BATCHES: usize = 65_536;
/// Upper bound on edge batch counts in `trace_edge_batches` (`255` is the skip sentinel).
const MAX_EDGE_BATCHES: usize = 254;

#[inline]
fn read_f64(bytes: &[u8], index: usize) -> f64 {
    let o = index * 8;
    f64::from_ne_bytes(bytes[o..o + 8].try_into().unwrap())
}

fn rect(v: &[f64]) -> Result<Rect, String> {
    match v {
        [x0, y0, x1, y1, ..] => Ok(Rect { x0: *x0, y0: *y0, x1: *x1, y1: *y1 }),
        _ => Err("a view is 4 numbers: x0, y0, x1, y1".into()),
    }
}

/// A decimals count as JS gave it (absent, NaN or out of range: the most there are).
fn decimals(v: Option<&f64>) -> u32 {
    match v {
        Some(&d) if d.is_finite() && d >= 0. => (d as u32).min(paint::MAX_DECIMALS),
        _ => paint::MAX_DECIMALS,
    }
}

/// Traces a frame's edges and nodes as SVG path data, one string per batch, for the renderer to draw
/// with `new Path2D(d)`: a few canvas calls a frame instead of several per edge and node.
#[class]
pub struct GraphPainter {
    edges: Vec<Edge>,
    x: Vec<f64>,
    y: Vec<f64>,
    r: Vec<f64>,
    edge_caps: Vec<(usize, usize)>,
    node_caps: Vec<usize>,
}

#[class]
impl GraphPainter {
    /// A painter with no edges or nodes yet.
    pub fn new() -> Self {
        GraphPainter {
            edges: Vec::new(),
            x: Vec::new(),
            y: Vec::new(),
            r: Vec::new(),
            edge_caps: Vec::new(),
            node_caps: Vec::new(),
        }
    }

    /// The edges, 5 f64 each: source, target, bend, self (1 or 0), loop index.
    pub fn set_edges(&mut self, edges: Vec<u8>) -> Result<(), String> {
        const STRIDE: usize = 5 * 8;
        if edges.len() % STRIDE != 0 {
            return Err("an edge is 5 f64".into());
        }
        let m = edges.len() / STRIDE;
        self.edges.clear();
        self.edges.reserve(m);
        for c in edges.chunks_exact(STRIDE) {
            let s = read_f64(c, 0);
            let t = read_f64(c, 1);
            let bend = read_f64(c, 2);
            let self_loop = read_f64(c, 3) != 0.;
            let loop_index = read_f64(c, 4);
            self.edges.push(Edge {
                source: if s.is_finite() && s >= 0. && s <= u32::MAX as f64 { s as u32 } else { u32::MAX },
                target: if t.is_finite() && t >= 0. && t <= u32::MAX as f64 { t as u32 } else { u32::MAX },
                bend,
                self_loop,
                loop_index: if loop_index.is_finite() && loop_index >= 0. { loop_index as u32 } else { 0 },
            });
        }
        Ok(())
    }

    /// The nodes for this frame, 3 f64 each: x, y, r.
    pub fn set_nodes(&mut self, nodes: Vec<u8>) -> Result<(), String> {
        const STRIDE: usize = 3 * 8;
        if nodes.len() % STRIDE != 0 {
            return Err("a node is 3 f64".into());
        }
        let n = nodes.len() / STRIDE;
        if n > MAX_NODES {
            return Err(format!("node count must be in 0..={MAX_NODES}, not {n}"));
        }
        self.x.clear();
        self.y.clear();
        self.r.clear();
        self.x.reserve(n);
        self.y.reserve(n);
        self.r.reserve(n);
        for c in nodes.chunks_exact(STRIDE) {
            self.x.push(read_f64(c, 0));
            self.y.push(read_f64(c, 1));
            self.r.push(read_f64(c, 2));
        }
        debug_assert_eq!(self.x.len(), n);
        Ok(())
    }

    /// The nodes' positions for this frame: x, y for each node `setNodes` last gave (their radii stay). Takes the
    /// buffer `ForceLayout.run` returned as it is (what follows the positions is ignored), so a frame
    /// after a tick costs no copying in JS.
    pub fn set_positions(&mut self, positions: Vec<u8>) -> Result<(), String> {
        let n = self.r.len();
        if positions.len() < n * 16 {
            return Err(format!("positions for {n} nodes need {} bytes, not {}", n * 16, positions.len()));
        }
        for (i, c) in positions[..n * 16].chunks_exact(16).enumerate() {
            self.x[i] = read_f64(c, 0);
            self.y[i] = read_f64(c, 1);
        }
        Ok(())
    }

    /// The edges' paths in `batches` batches (0..=254): one u8 batch per edge (`0..batches`, 255 or
    /// `>= batches` leaves it out), with `style` = x0, y0, x1, y1 (the graph-space view), arrows
    /// (1 or 0), arrow length, and optionally the most decimals a coordinate gets (0 to 2, default 2).
    /// Returns `batches * 2` strings: `[lines_0, arrows_0, lines_1, arrows_1, ...]`.
    pub fn trace_edge_batches(&mut self, keys: Vec<u8>, batches: f64, style: Vec<f64>) -> Result<Vec<String>, String> {
        if !batches.is_finite() || batches < 0. || batches > MAX_EDGE_BATCHES as f64 || batches.fract() != 0. {
            return Err(format!("batches must be an integer in 0..={MAX_EDGE_BATCHES}, not {batches}"));
        }
        let batch_count = batches as usize;
        let view = rect(&style)?;
        let style = EdgeStyle {
            view,
            arrows: style.get(4).is_some_and(|&a| a != 0.),
            arrow_len: style.get(5).copied().unwrap_or(0.),
            decimals: decimals(style.get(6)),
        };
        let out = paint::trace_edge_batches_with_caps(
            &self.edges,
            &keys,
            batch_count,
            &self.x,
            &self.y,
            &self.r,
            &style,
            &self.edge_caps,
        );
        self.edge_caps.clear();
        self.edge_caps.extend(out.iter().map(|b| (b.lines.len(), b.arrows.len())));
        Ok(out.into_iter().flat_map(|b| [b.lines, b.arrows]).collect())
    }

    /// The edges' paths, one u8 state per edge (0 dimmed, 1 normal, 2 highlighted, else left out), with
    /// `style` = x0, y0, x1, y1 (the graph-space view), arrows (1 or 0), arrow length, and optionally the
    /// most decimals a coordinate gets (0 to 2, default 2). Returns six strings: the lines and arrow heads
    /// of states 0, 1 and 2.
    pub fn trace_edges(&mut self, states: Vec<u8>, style: Vec<f64>) -> Result<Vec<String>, String> {
        self.trace_edge_batches(states, 3., style)
    }

    /// The nodes' circles in `batches` paths: one u32 batch per node (u32::MAX leaves it out), and the
    /// graph-space view (x0, y0, x1, y1) outside which nodes are left out, then optionally the most
    /// decimals a coordinate gets (0 to 2, default 2).
    pub fn trace_nodes(&mut self, keys: Vec<u8>, batches: f64, view: Vec<f64>) -> Result<Vec<String>, String> {
        if keys.len() % 4 != 0 {
            return Err("keys must hold u32 values".into());
        }
        if !batches.is_finite() || batches < 0. || batches > MAX_NODE_BATCHES as f64 || batches.fract() != 0. {
            return Err(format!("batches must be an integer in 0..={MAX_NODE_BATCHES}, not {batches}"));
        }
        let batch_count = batches as usize;
        let rect = rect(&view)?;
        let decimals = decimals(view.get(4));
        let key_iter = keys.chunks_exact(4).map(|c| u32::from_ne_bytes(c.try_into().unwrap()));
        let out = paint::trace_nodes_iter(key_iter, batch_count, &self.x, &self.y, &self.r, &rect, decimals, &self.node_caps);
        self.node_caps.clear();
        self.node_caps.extend(out.iter().map(String::len));
        Ok(out)
    }
}

/// Values per node in the state `tick` takes: x, y, vx, vy, fx, fy (NaN: free), r.
const IN: usize = 7;
/// Values per node in the state `tick` returns: x, y, vx, vy, fx, fy (a bad position put back moves its pin).
const OUT: usize = 6;

/// A force layout (link, Barnes–Hut many-body, gravity, group and collision forces) that nsh-graph's
/// `ForceSimulation` runs its ticks on. Give it the links and groups with `setGraph`, the settings with
/// `setConfig`, then call `tick` with the nodes' state.
#[class]
pub struct ForceLayout {
    sim: Simulation,
    nodes: Nodes,
}

#[class]
impl ForceLayout {
    /// An empty layout with nsh-graph's default settings.
    pub fn new() -> Self {
        ForceLayout { sim: Simulation::default(), nodes: Nodes::default() }
    }

    /// The settings, in `ForceConfig`'s order: linkDistance, charge, theta, chargeDistanceMax,
    /// collidePadding, gravity, groupStrength, velocityDecay, alphaDecay, alphaMin.
    pub fn set_config(&mut self, values: Vec<f64>) -> Result<(), String> {
        let [link_distance, charge, theta, charge_distance_max, collide_padding, gravity, group_strength, velocity_decay, alpha_decay, alpha_min] =
            values[..]
        else {
            return Err(format!("setConfig takes 10 values, not {}", values.len()));
        };
        self.sim.config = Config {
            link_distance,
            charge,
            theta,
            charge_distance_max,
            collide_padding,
            gravity,
            group_strength,
            velocity_decay,
            alpha_decay,
            alpha_min,
        };
        Ok(())
    }

    /// The graph's shape for `count` nodes: `links` as u32 pairs (source, target), `groups` one i32 per
    /// node (-1 for none).
    pub fn set_graph(&mut self, count: f64, links: Vec<u8>, groups: Vec<u8>) -> Result<(), String> {
        if !count.is_finite() || count < 0. || count > MAX_NODES as f64 || count.fract() != 0. {
            return Err(format!("count must be an integer in 0..={MAX_NODES}, not {count}"));
        }
        let n = count as usize;
        if links.len() % 8 != 0 {
            return Err("links must hold u32 pairs".into());
        }
        if groups.len() % 4 != 0 {
            return Err("groups must hold i32 values".into());
        }
        let pairs = links.chunks_exact(8).map(|c| {
            (u32::from_ne_bytes(c[0..4].try_into().unwrap()), u32::from_ne_bytes(c[4..8].try_into().unwrap()))
        });
        let group_iter = groups.chunks_exact(4).map(|c| i32::from_ne_bytes(c.try_into().unwrap()));
        self.sim.set_graph_iter(n, pairs, group_iter);
        self.nodes.resize(n);
        Ok(())
    }

    /// Runs `iterations` ticks from `alpha` toward `alphaTarget`. `state` holds 7 f64 per node (x, y,
    /// vx, vy, fx, fy, r; NaN for a free fx / fy). Returns 6 f64 per node (x, y, vx, vy, fx, fy) and then
    /// the alpha reached.
    pub fn tick(&mut self, state: Vec<u8>, iterations: f64, alpha: f64, alpha_target: f64) -> Result<Vec<u8>, String> {
        const STRIDE: usize = IN * 8;
        if state.len() % STRIDE != 0 {
            return Err(format!("state must hold {IN} f64 per node"));
        }
        let n = state.len() / STRIDE;
        if n > MAX_NODES {
            return Err(format!("node count must be in 0..={MAX_NODES}, not {n}"));
        }
        if n != self.nodes.len() {
            // setGraph was given another count: follow the state; links past n are skipped in apply_links.
            self.nodes.resize(n);
        }
        for (i, c) in state.chunks_exact(STRIDE).enumerate() {
            self.nodes.x[i] = read_f64(c, 0);
            self.nodes.y[i] = read_f64(c, 1);
            self.nodes.vx[i] = read_f64(c, 2);
            self.nodes.vy[i] = read_f64(c, 3);
            self.nodes.fx[i] = read_f64(c, 4);
            self.nodes.fy[i] = read_f64(c, 5);
            self.nodes.r[i] = read_f64(c, 6);
        }
        self.sim.alpha = alpha;
        self.sim.alpha_target = alpha_target;
        let iters = if iterations.is_finite() { iterations.clamp(0., 10_000.) as u32 } else { 0 };
        self.sim.tick(&mut self.nodes, iters);

        let mut out = Vec::with_capacity((n * OUT + 1) * 8);
        let nodes = &self.nodes;
        for i in 0..n {
            for v in [nodes.x[i], nodes.y[i], nodes.vx[i], nodes.vy[i], nodes.fx[i], nodes.fy[i]] {
                out.extend_from_slice(&v.to_ne_bytes());
            }
        }
        out.extend_from_slice(&self.sim.alpha.to_ne_bytes());
        Ok(out)
    }

    // ---- The layout keeps the nodes' state between ticks: JS sends what it changed, and gets positions
    // back. On QuickJS, copying every node's seven values in and six out took a third of a tick.

    /// Takes the whole state, 7 f64 per node (x, y, vx, vy, fx, fy, r; NaN for a free fx / fy), and keeps
    /// it for `run`. The node count follows the state.
    pub fn load(&mut self, state: Vec<u8>) -> Result<(), String> {
        const STRIDE: usize = IN * 8;
        if state.len() % STRIDE != 0 {
            return Err(format!("state must hold {IN} f64 per node"));
        }
        let n = state.len() / STRIDE;
        if n > MAX_NODES {
            return Err(format!("node count must be in 0..={MAX_NODES}, not {n}"));
        }
        self.nodes.resize(n);
        for (i, c) in state.chunks_exact(STRIDE).enumerate() {
            self.nodes.x[i] = read_f64(c, 0);
            self.nodes.y[i] = read_f64(c, 1);
            self.nodes.vx[i] = read_f64(c, 2);
            self.nodes.vy[i] = read_f64(c, 3);
            self.nodes.fx[i] = read_f64(c, 4);
            self.nodes.fy[i] = read_f64(c, 5);
            self.nodes.r[i] = read_f64(c, 6);
        }
        Ok(())
    }

    /// Changes every node at once, 5 f64 each (x, y, fx, fy, r), for the node count `load` gave. Their
    /// velocities stay, or start over at 0 when `reset_velocity` is not 0.
    pub fn update(&mut self, state: Vec<u8>, reset_velocity: f64) -> Result<(), String> {
        const PER: usize = 5;
        const STRIDE: usize = PER * 8;
        let n = self.nodes.len();
        if state.len() != n * STRIDE {
            return Err(format!("update takes {PER} f64 for each of {n} nodes"));
        }
        let reset = reset_velocity != 0.;
        for (i, c) in state.chunks_exact(STRIDE).enumerate() {
            self.set_node(i, read_f64(c, 0), read_f64(c, 1), read_f64(c, 2), read_f64(c, 3), read_f64(c, 4), reset);
        }
        Ok(())
    }

    /// Changes some nodes, 6 f64 each: index, x, y, fx, fy, r. Their velocities stay. Indices past the
    /// node count are skipped.
    pub fn patch(&mut self, entries: Vec<u8>) -> Result<(), String> {
        const PER: usize = 6;
        const STRIDE: usize = PER * 8;
        if entries.len() % STRIDE != 0 {
            return Err(format!("a patch entry is {PER} f64"));
        }
        for c in entries.chunks_exact(STRIDE) {
            let i = read_f64(c, 0);
            if i.is_finite() && i >= 0. && i.fract() == 0. && (i as usize) < self.nodes.len() {
                self.set_node(i as usize, read_f64(c, 1), read_f64(c, 2), read_f64(c, 3), read_f64(c, 4), read_f64(c, 5), false);
            }
        }
        Ok(())
    }

    /// Runs `iterations` ticks from `alpha` toward `alphaTarget` on the state kept. Returns 2 f64 per node
    /// (x, y), then the alpha reached, then how many pins the tick moved (it moves the pin of a node whose
    /// position or pin was not a finite number) and for each 3 f64: index, fx, fy.
    pub fn run(&mut self, iterations: f64, alpha: f64, alpha_target: f64) -> Vec<u8> {
        let n = self.nodes.len();
        self.sim.alpha = alpha;
        self.sim.alpha_target = alpha_target;
        let iters = if iterations.is_finite() { iterations.clamp(0., 10_000.) as u32 } else { 0 };
        self.sim.tick(&mut self.nodes, iters);

        let moved = self.sim.moved_pins();
        let mut out = Vec::with_capacity((n * 2 + 2 + moved.len() * 3) * 8);
        for i in 0..n {
            out.extend_from_slice(&self.nodes.x[i].to_ne_bytes());
            out.extend_from_slice(&self.nodes.y[i].to_ne_bytes());
        }
        out.extend_from_slice(&self.sim.alpha.to_ne_bytes());
        out.extend_from_slice(&(moved.len() as f64).to_ne_bytes());
        for &i in moved {
            for v in [i as f64, self.nodes.fx[i], self.nodes.fy[i]] {
                out.extend_from_slice(&v.to_ne_bytes());
            }
        }
        out
    }

    /// The velocities kept, 2 f64 per node (vx, vy).
    pub fn velocities(&self) -> Vec<u8> {
        let n = self.nodes.len();
        let mut out = Vec::with_capacity(n * 16);
        for i in 0..n {
            out.extend_from_slice(&self.nodes.vx[i].to_ne_bytes());
            out.extend_from_slice(&self.nodes.vy[i].to_ne_bytes());
        }
        out
    }
}

impl ForceLayout {
    #[allow(clippy::too_many_arguments)]
    fn set_node(&mut self, i: usize, x: f64, y: f64, fx: f64, fy: f64, r: f64, reset_velocity: bool) {
        let n = &mut self.nodes;
        n.x[i] = x;
        n.y[i] = y;
        n.fx[i] = fx;
        n.fy[i] = fy;
        n.r[i] = r;
        if reset_velocity {
            n.vx[i] = 0.;
            n.vy[i] = 0.;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(v: &[f64]) -> Vec<u8> {
        v.iter().flat_map(|x| x.to_ne_bytes()).collect()
    }
    fn floats(b: &[u8]) -> Vec<f64> {
        b.chunks_exact(8).map(|c| f64::from_ne_bytes(c.try_into().unwrap())).collect()
    }

    /// A ring of `n` nodes with a chord, node 2 pinned.
    fn layout(n: usize) -> (ForceLayout, Vec<f64>) {
        let mut l = ForceLayout::new();
        let mut pairs: Vec<u8> = Vec::new();
        for i in 0..n as u32 {
            pairs.extend_from_slice(&i.to_ne_bytes());
            pairs.extend_from_slice(&((i + 1) % n as u32).to_ne_bytes());
        }
        pairs.extend_from_slice(&0u32.to_ne_bytes());
        pairs.extend_from_slice(&(n as u32 / 2).to_ne_bytes());
        let groups: Vec<u8> = (0..n as i32).flat_map(|i| (if i % 3 == 0 { 0i32 } else { -1i32 }).to_ne_bytes()).collect();
        l.set_graph(n as f64, pairs, groups).unwrap();
        let mut state = Vec::new();
        for i in 0..n {
            let a = i as f64;
            let pinned = i == 2;
            state.extend_from_slice(&[a.cos() * 50. + a, a.sin() * 50., 0., 0., if pinned { 40. } else { f64::NAN }, if pinned { 5. } else { f64::NAN }, 10. + (i % 4) as f64]);
        }
        (l, state)
    }

    #[test]
    fn keeping_the_state_gives_the_same_layout_as_sending_it_every_tick() {
        let n = 40;
        let (mut sent, mut state) = layout(n);
        let (mut kept, s0) = layout(n);
        kept.load(bytes(&s0)).unwrap();
        let mut alpha = 1.;
        for t in 0..30 {
            // Half way, node 5 is dragged (pinned somewhere else) and every radius grows by 1.
            if t == 15 {
                state[5 * IN + 4] = -80.;
                state[5 * IN + 5] = 30.;
                kept.patch(bytes(&[5., state[5 * IN], state[5 * IN + 1], -80., 30., state[5 * IN + 6]])).unwrap();
                let mut all = Vec::new();
                for i in 0..n {
                    state[i * IN + 6] += 1.;
                    let b = i * IN;
                    all.extend_from_slice(&[state[b], state[b + 1], state[b + 4], state[b + 5], state[b + 6]]);
                }
                kept.update(bytes(&all), 0.).unwrap();
            }
            let out = floats(&sent.tick(bytes(&state), 1., alpha, 0.).unwrap());
            let got = floats(&kept.run(1., alpha, 0.));
            for i in 0..n {
                let b = i * IN;
                for k in 0..OUT {
                    state[b + k] = out[i * OUT + k];
                }
                assert_eq!(got[i * 2], out[i * OUT], "x of node {i} at tick {t}");
                assert_eq!(got[i * 2 + 1], out[i * OUT + 1], "y of node {i} at tick {t}");
            }
            assert_eq!(got[n * 2], out[n * OUT], "alpha at tick {t}");
            assert_eq!(got[n * 2 + 1], 0., "no pins moved");
            alpha = out[n * OUT];
        }
        let v = floats(&kept.velocities());
        for i in 0..n {
            assert_eq!(v[i * 2], state[i * IN + 2]);
            assert_eq!(v[i * 2 + 1], state[i * IN + 3]);
        }
    }

    #[test]
    fn a_bad_position_is_repaired_and_its_moved_pin_reported() {
        let n = 6;
        // A pinned node with a non-finite pin (while x/y are finite) must be repaired and reported.
        let (mut l, mut s) = layout(n);
        s[2 * IN + 4] = f64::INFINITY;
        l.load(bytes(&s)).unwrap();
        let out = floats(&l.run(1., 1., 0.));
        assert!(out[..n * 2].iter().all(|v| v.is_finite()));
        assert_eq!(out[n * 2 + 1], 1., "expected exactly 1 moved pin");
        assert_eq!(out[n * 2 + 2], 2.);
        assert_eq!(out[n * 2 + 3], out[2 * 2]);
        assert_eq!(out[n * 2 + 4], out[2 * 2 + 1]);

        // A single free NaN node must be repaired before forces run, without poisoning healthy nodes.
        let (mut l2, mut s2) = layout(n);
        for i in 0..n {
            s2[i * IN] += 1000.;
            s2[i * IN + 1] += 1000.;
        }
        s2[4 * IN] = f64::NAN;
        l2.load(bytes(&s2)).unwrap();
        let out2 = floats(&l2.run(1., 1., 0.));
        assert!(out2[..n * 2].iter().all(|v| v.is_finite()));
        assert_eq!(out2[n * 2 + 1], 0., "healthy pin should not move");
        assert_eq!((out2[2 * 2], out2[2 * 2 + 1]), (40., 5.));
        for i in [0, 1, 3, 5] {
            assert!(out2[i * 2] > 500. && out2[i * 2 + 1] > 500., "healthy node {i} was poisoned");
        }
    }

    #[test]
    fn update_can_start_velocities_over() {
        let (mut l, s) = layout(8);
        l.load(bytes(&s)).unwrap();
        l.run(5., 1., 0.);
        assert!(floats(&l.velocities()).iter().any(|v| *v != 0.));
        let all: Vec<f64> = (0..8).flat_map(|i| [s[i * IN], s[i * IN + 1], s[i * IN + 4], s[i * IN + 5], s[i * IN + 6]]).collect();
        l.update(bytes(&all), 1.).unwrap();
        assert!(floats(&l.velocities()).iter().all(|v| *v == 0.));
        assert!(l.update(bytes(&all[..10]), 0.).is_err());
    }

    #[test]
    fn shrinking_state_and_invalid_ffi_inputs_are_handled_safely() {
        let (mut l, s) = layout(10);
        let smaller = &s[..4 * IN];
        let out = floats(&l.tick(bytes(smaller), 3., 1., 0.).unwrap());
        assert_eq!(out.len(), 4 * OUT + 1);
        assert!(out.iter().all(|v| v.is_finite() || v.is_nan()));
        assert!(out[..4 * OUT].chunks_exact(OUT).all(|c| c[0].is_finite() && c[1].is_finite()));

        l.load(bytes(smaller)).unwrap();
        let ran = floats(&l.run(3., 1., 0.));
        assert!(ran[..4 * 2].iter().all(|v| v.is_finite()));

        assert!(l.set_graph(f64::INFINITY, Vec::new(), Vec::new()).is_err());
        assert!(l.set_graph(f64::NAN, Vec::new(), Vec::new()).is_err());
        assert!(l.set_graph(-1., Vec::new(), Vec::new()).is_err());
        assert!(l.set_graph(1.5, Vec::new(), Vec::new()).is_err());
        assert!(l.set_graph(2., vec![0u8; 4], Vec::new()).is_err());
        assert!(l.set_graph(2., Vec::new(), vec![0u8; 3]).is_err());

        // Overflow / sparse group IDs must not panic or OOM.
        let bad_groups: Vec<u8> = [i32::MAX, 500_000_000i32, -10i32, 0i32].into_iter().flat_map(i32::to_ne_bytes).collect();
        l.set_graph(4., Vec::new(), bad_groups).unwrap();
        l.load(bytes(smaller)).unwrap();
        let ran2 = floats(&l.run(2., 1., 0.));
        assert!(ran2[..4 * 2].iter().all(|v| v.is_finite()));
    }

    #[test]
    fn painter_validates_inputs_and_traces_edge_batches() {
        let mut p = GraphPainter::new();
        assert!(p.set_edges(vec![0u8; 41]).is_err());
        assert!(p.set_nodes(vec![0u8; 25]).is_err());
        assert!(p.trace_nodes(vec![0u8; 3], 1., vec![0., 0., 10., 10.]).is_err());
        assert!(p.trace_nodes(Vec::new(), f64::NAN, vec![0., 0., 10., 10.]).is_err());
        assert!(p.trace_nodes(Vec::new(), 1e9, vec![0., 0., 10., 10.]).is_err());
        assert!(p.trace_edge_batches(Vec::new(), 255., vec![0., 0., 10., 10.]).is_err());
        assert!(p.trace_edge_batches(Vec::new(), -1., vec![0., 0., 10., 10.]).is_err());
        assert!(p.trace_edge_batches(Vec::new(), f64::NAN, vec![0., 0., 10., 10.]).is_err());

        p.set_nodes(bytes(&[0., 0., 10., 100., 0., 10., 50., 80., 10.])).unwrap();
        p.set_edges(bytes(&[
            0., 1., 0., 0., 0.,
            1., 2., 0., 0., 0.,
            2., 0., 12., 0., 0.,
            0., 0., 0., 1., 0.,
        ]))
        .unwrap();
        let style = vec![-200., -200., 200., 200., 1., 8., 2.];
        let b1 = p.trace_edge_batches(vec![0, 3, 4, 255], 5., style.clone()).unwrap();
        let b2 = p.trace_edge_batches(vec![0, 3, 4, 255], 5., style.clone()).unwrap();
        assert_eq!(b1, b2);
        assert_eq!(b1.len(), 10);
        assert!(!b1[0].is_empty() && !b1[1].is_empty());
        assert!(b1[2].is_empty() && b1[4].is_empty());
        assert!(!b1[6].is_empty() && !b1[8].is_empty());

        let legacy = p.trace_edges(vec![0, 1, 2, 255], style.clone()).unwrap();
        let batched = p.trace_edge_batches(vec![0, 1, 2, 255], 3., style).unwrap();
        assert_eq!(batched, legacy);
    }

    #[test]
    fn patch_rejects_fractional_indices_and_moved_pins_deduplicate() {
        let (mut l, mut s) = layout(6);
        // Pin nodes 1, 2, and 3 with non-finite pins so all three are repaired on tick 1.
        for i in [1, 2, 3] {
            s[i * IN + 4] = f64::INFINITY;
            s[i * IN + 5] = f64::NEG_INFINITY;
        }
        l.load(bytes(&s)).unwrap();
        // Fractional index 0.5 must be ignored rather than truncated to node 0.
        let orig_x0 = s[0];
        l.patch(bytes(&[0.5, 999., 999., 999., 999., 10.])).unwrap();
        let out = floats(&l.run(3., 1., 0.));
        assert_ne!(out[0], 999.);
        assert!((out[0] - orig_x0).abs() < 200.);
        // Exactly 3 unique moved pins reported even across 3 iterations.
        assert_eq!(out[6 * 2 + 1], 3.);
        let mut pins = [out[6 * 2 + 2] as usize, out[6 * 2 + 5] as usize, out[6 * 2 + 8] as usize];
        pins.sort_unstable();
        assert_eq!(pins, [1, 2, 3]);
        // Subsequent tick reports 0 moved pins (seen flags cleared cleanly).
        let out2 = floats(&l.run(1., 0.5, 0.));
        assert_eq!(out2[6 * 2 + 1], 0.);
    }
}
