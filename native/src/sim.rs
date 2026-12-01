//! The force layout, as `src/simulation.ts` and `src/quadtree.ts` have it: link springs, Barnes–Hut
//! many-body repulsion, gravity toward the origin, a pull of each group toward its centroid and circle
//! collision on a spatial hash. Velocities decay every tick and `alpha` cools the system until it stops.
//!
//! It follows the TypeScript step for step, so both lay out the same graph the same way; the one
//! difference is that it keeps the configured `theta` at every size (the TypeScript coarsens it past 300
//! nodes to stay fast on QuickJS). Every buffer is kept between ticks, so a tick allocates nothing once
//! the graph's size is reached.

/// The settings, as `ForceConfig` names them in TypeScript.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Config {
    pub link_distance: f64,
    pub charge: f64,
    pub theta: f64,
    pub charge_distance_max: f64,
    pub collide_padding: f64,
    pub gravity: f64,
    pub group_strength: f64,
    pub velocity_decay: f64,
    pub alpha_decay: f64,
    pub alpha_min: f64,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            link_distance: 90.,
            charge: -320.,
            theta: 0.9,
            charge_distance_max: f64::INFINITY,
            collide_padding: 10.,
            gravity: 0.04,
            group_strength: 0.12,
            velocity_decay: 0.4,
            alpha_decay: 1. - 0.001f64.powf(1. / 300.),
            alpha_min: 0.001,
        }
    }
}

/// The nodes, as columns. `fx` / `fy` are NaN for a node the forces move.
#[derive(Clone, Debug, Default)]
pub struct Nodes {
    pub x: Vec<f64>,
    pub y: Vec<f64>,
    pub vx: Vec<f64>,
    pub vy: Vec<f64>,
    pub fx: Vec<f64>,
    pub fy: Vec<f64>,
    pub r: Vec<f64>,
}

impl Nodes {
    pub fn len(&self) -> usize {
        self.x.len()
    }

    pub fn is_empty(&self) -> bool {
        self.x.is_empty()
    }

    pub fn resize(&mut self, n: usize) {
        for v in [&mut self.x, &mut self.y, &mut self.vx, &mut self.vy, &mut self.r] {
            v.resize(n, 0.);
        }
        self.fx.resize(n, f64::NAN);
        self.fy.resize(n, f64::NAN);
    }
}

/// The TypeScript `lcg`: the same numbers from the same seed.
#[derive(Clone, Debug)]
pub struct Lcg(u32);

impl Lcg {
    pub fn new(seed: u32) -> Self {
        Lcg(if seed == 0 { 1 } else { seed })
    }

    pub fn next(&mut self) -> f64 {
        self.0 = 1664525u32.wrapping_mul(self.0).wrapping_add(1013904223);
        self.0 as f64 / 4294967296.
    }

    fn jiggle(&mut self) -> f64 {
        (self.next() - 0.5) * 1e-6
    }
}

pub struct Simulation {
    pub config: Config,
    pub alpha: f64,
    pub alpha_target: f64,
    links: Vec<(u32, u32)>,
    link_strength: Vec<f64>,
    link_bias: Vec<f64>,
    /// Each node's group, as an index into the group sums, or -1.
    groups: Vec<i32>,
    group_count: usize,
    group_sums: Vec<(f64, f64, u32)>,
    random: Lcg,
    many_body: ManyBody,
    collider: Collider,
    /// Indices of nodes whose pin (`fx` / `fy`) was repaired during the last `tick`.
    moved_pins: Vec<usize>,
    /// Lazy marker per node index so deduplicating `moved_pins` stays O(1).
    moved_pin_seen: Vec<u8>,
}

impl Default for Simulation {
    fn default() -> Self {
        Self::new(Config::default())
    }
}

impl Simulation {
    pub fn new(config: Config) -> Self {
        Simulation {
            config,
            alpha: 1.,
            alpha_target: 0.,
            links: Vec::new(),
            link_strength: Vec::new(),
            link_bias: Vec::new(),
            groups: Vec::new(),
            group_count: 0,
            group_sums: Vec::new(),
            random: Lcg::new(7),
            many_body: ManyBody::default(),
            collider: Collider::default(),
            moved_pins: Vec::new(),
            moved_pin_seen: Vec::new(),
        }
    }

    /// Indices of nodes whose pin was repaired during the last `tick`.
    pub fn moved_pins(&self) -> &[usize] {
        &self.moved_pins
    }

    /// Sets the links (node index pairs) and each node's group (-1 for none) for `n` nodes. Links to
    /// nodes past `n` and group ids outside `0..n` are left out.
    pub fn set_graph(&mut self, n: usize, links: &[(u32, u32)], groups: &[i32]) {
        self.set_graph_iter(n, links.iter().copied(), groups.iter().copied());
    }

    /// Streaming version of `set_graph` (avoids intermediate `Vec`s at the FFI boundary).
    pub fn set_graph_iter<L, G>(&mut self, n: usize, links: L, mut groups: G)
    where
        L: IntoIterator<Item = (u32, u32)>,
        G: Iterator<Item = i32>,
    {
        self.links.clear();
        self.links.extend(links.into_iter().filter(|&(s, t)| (s as usize) < n && (t as usize) < n));
        let mut count = vec![0u32; n];
        for &(s, t) in &self.links {
            count[s as usize] = count[s as usize].saturating_add(1);
            count[t as usize] = count[t as usize].saturating_add(1);
        }
        self.link_strength.clear();
        self.link_strength.reserve(self.links.len());
        self.link_bias.clear();
        self.link_bias.reserve(self.links.len());
        for &(s, t) in &self.links {
            let cs = count[s as usize];
            let ct = count[t as usize];
            self.link_strength.push(1. / cs.min(ct).max(1) as f64);
            let (csf, ctf) = (cs as f64, ct as f64);
            self.link_bias.push(csf / (csf + ctf).max(1.));
        }
        self.groups.clear();
        self.groups.reserve(n);
        let mut group_count = 0usize;
        for _ in 0..n {
            let g = groups.next().unwrap_or(-1);
            if g >= 0 && (g as usize) < n {
                self.groups.push(g);
                group_count = group_count.max(g as usize + 1);
            } else {
                self.groups.push(-1);
            }
        }
        self.group_count = group_count;
        self.group_sums.clear();
        self.group_sums.resize(self.group_count, (0., 0., 0));
    }

    pub fn running(&self) -> bool {
        self.alpha >= self.config.alpha_min || self.alpha_target > 0.
    }

    fn record_moved_pin(&mut self, i: usize, len: usize) {
        if self.moved_pin_seen.len() < len {
            self.moved_pin_seen.resize(len, 0);
        }
        if self.moved_pin_seen[i] == 0 {
            self.moved_pin_seen[i] = 1;
            self.moved_pins.push(i);
        }
    }

    /// Repairs non-finite node state before forces run so one bad node cannot poison healthy nodes.
    fn sanitize(&mut self, nodes: &mut Nodes) {
        let len = nodes.len();
        for i in 0..len {
            if !nodes.r[i].is_finite() || nodes.r[i] < 0. {
                nodes.r[i] = 0.;
            }
            if !nodes.vx[i].is_finite() {
                nodes.vx[i] = 0.;
            }
            if !nodes.vy[i].is_finite() {
                nodes.vy[i] = 0.;
            }
            let fx_pinned = !nodes.fx[i].is_nan();
            let fy_pinned = !nodes.fy[i].is_nan();
            let pin_bad = (fx_pinned && !nodes.fx[i].is_finite()) || (fy_pinned && !nodes.fy[i].is_finite());
            if !nodes.x[i].is_finite() || !nodes.y[i].is_finite() || pin_bad {
                if !pin_bad {
                    if !nodes.x[i].is_finite() && fx_pinned {
                        nodes.x[i] = nodes.fx[i];
                    }
                    if !nodes.y[i].is_finite() && fy_pinned {
                        nodes.y[i] = nodes.fy[i];
                    }
                }
                if pin_bad || !nodes.x[i].is_finite() || !nodes.y[i].is_finite() {
                    nodes.x[i] = (self.random.next() - 0.5) * 100.;
                    nodes.y[i] = (self.random.next() - 0.5) * 100.;
                    nodes.vx[i] = 0.;
                    nodes.vy[i] = 0.;
                    if fx_pinned || fy_pinned {
                        if fx_pinned {
                            nodes.fx[i] = nodes.x[i];
                        }
                        if fy_pinned {
                            nodes.fy[i] = nodes.y[i];
                        }
                        self.record_moved_pin(i, len);
                    }
                }
            }
        }
    }

    /// Advances `iterations` ticks.
    pub fn tick(&mut self, nodes: &mut Nodes, iterations: u32) {
        for &i in &self.moved_pins {
            if let Some(slot) = self.moved_pin_seen.get_mut(i) {
                *slot = 0;
            }
        }
        self.moved_pins.clear();
        for _ in 0..iterations {
            self.alpha += (self.alpha_target - self.alpha) * self.config.alpha_decay;
            if nodes.is_empty() {
                continue;
            }
            self.sanitize(nodes);
            self.apply_links(nodes);
            let c = self.config;
            self.many_body
                .apply(nodes, c.charge, c.theta, c.charge_distance_max, self.alpha, &mut self.random);
            self.apply_gravity(nodes);
            if c.group_strength > 0. {
                self.apply_groups(nodes);
            }
            self.collider.apply(nodes, c.collide_padding, 0.7, &mut self.random);
            let keep = 1. - c.velocity_decay;
            let len = nodes.len();
            for i in 0..len {
                if !nodes.fx[i].is_nan() {
                    nodes.x[i] = nodes.fx[i];
                    nodes.vx[i] = 0.;
                } else {
                    nodes.vx[i] *= keep;
                    nodes.x[i] += nodes.vx[i];
                }
                if !nodes.fy[i].is_nan() {
                    nodes.y[i] = nodes.fy[i];
                    nodes.vy[i] = 0.;
                } else {
                    nodes.vy[i] *= keep;
                    nodes.y[i] += nodes.vy[i];
                }
                // One bad number would spread to every node through the forces: put the node back instead.
                if !nodes.x[i].is_finite() || !nodes.y[i].is_finite() {
                    nodes.x[i] = (self.random.next() - 0.5) * 100.;
                    nodes.y[i] = (self.random.next() - 0.5) * 100.;
                    nodes.vx[i] = 0.;
                    nodes.vy[i] = 0.;
                    if !nodes.fx[i].is_nan() || !nodes.fy[i].is_nan() {
                        if !nodes.fx[i].is_nan() {
                            nodes.fx[i] = nodes.x[i];
                        }
                        if !nodes.fy[i].is_nan() {
                            nodes.fy[i] = nodes.y[i];
                        }
                        self.record_moved_pin(i, len);
                    }
                }
            }
        }
    }

    fn apply_links(&mut self, n: &mut Nodes) {
        let alpha = self.alpha;
        let base = self.config.link_distance;
        let len = n.len();
        for (i, &(s, t)) in self.links.iter().enumerate() {
            let (s, t) = (s as usize, t as usize);
            if s == t || s >= len || t >= len {
                continue;
            }
            let mut x = n.x[t] + n.vx[t] - n.x[s] - n.vx[s];
            if x == 0. || x.is_nan() {
                x = self.random.jiggle();
            }
            let mut y = n.y[t] + n.vy[t] - n.y[s] - n.vy[s];
            if y == 0. || y.is_nan() {
                y = self.random.jiggle();
            }
            let mut l = (x * x + y * y).sqrt();
            let distance = base + (n.r[s] + n.r[t]) * 0.5;
            l = (l - distance) / l * alpha * self.link_strength[i];
            x *= l;
            y *= l;
            let b = self.link_bias[i];
            n.vx[t] -= x * b;
            n.vy[t] -= y * b;
            n.vx[s] += x * (1. - b);
            n.vy[s] += y * (1. - b);
        }
    }

    fn apply_gravity(&self, n: &mut Nodes) {
        let g = self.config.gravity * self.alpha;
        if g == 0. {
            return;
        }
        for i in 0..n.len() {
            n.vx[i] -= n.x[i] * g;
            n.vy[i] -= n.y[i] * g;
        }
    }

    fn apply_groups(&mut self, n: &mut Nodes) {
        if self.group_count == 0 {
            return;
        }
        self.group_sums.iter_mut().for_each(|s| *s = (0., 0., 0));
        for i in 0..n.len() {
            let g = self.groups.get(i).copied().unwrap_or(-1);
            if g < 0 {
                continue;
            }
            let s = &mut self.group_sums[g as usize];
            s.0 += n.x[i];
            s.1 += n.y[i];
            s.2 += 1;
        }
        let k = self.config.group_strength * self.alpha;
        for i in 0..n.len() {
            let g = self.groups.get(i).copied().unwrap_or(-1);
            if g < 0 {
                continue;
            }
            let (sx, sy, c) = self.group_sums[g as usize];
            if c < 2 {
                continue;
            }
            let c = c as f64;
            n.vx[i] += (sx / c - n.x[i]) * k;
            n.vy[i] += (sy / c - n.y[i]) * k;
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Barnes–Hut

const MAX_DEPTH: u32 = 24;
const NONE: i32 = -1;
/// A leaf holds up to this many points before it splits. The force walks the tree once per leaf rather
/// than once per node, and shares what it finds with the leaf's points.
const LEAF_POINTS: usize = 12;

#[derive(Clone, Copy, Default)]
struct Quad {
    x0: f64,
    y0: f64,
    size: f64,
    value: f64,
    cx: f64,
    cy: f64,
    kids: [i32; 4],
    /// The quad's points: `order[start..end]`.
    start: u32,
    end: u32,
    leaf: bool,
}

#[derive(Default)]
pub struct ManyBody {
    quads: Vec<Quad>,
    /// Node indices, sorted leaf by leaf: each quad's points are one range of it.
    order: Vec<u32>,
    scratch: Vec<u32>,
    /// The points' positions in `order`'s order, so a leaf's points sit next to each other.
    px: Vec<f64>,
    py: Vec<f64>,
    /// Quads to split while building, with their depth.
    building: Vec<(i32, u32)>,
    leaves: Vec<i32>,
    stack: Vec<i32>,
    /// For the leaf being visited: the quads far enough to act as one body, and the ranges of points
    /// near enough to count one by one.
    far_x: Vec<f64>,
    far_y: Vec<f64>,
    far_v: Vec<f64>,
    near: Vec<(u32, u32)>,
}

impl ManyBody {
    /// Sorts the points into a tree whose leaves hold at most `LEAF_POINTS` (or are `MAX_DEPTH` deep, as
    /// points at one place end up). Children always come after their parent.
    fn build(&mut self, n: &Nodes) {
        let count = n.len();
        let (mut x0, mut y0, mut x1, mut y1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
        for i in 0..count {
            x0 = x0.min(n.x[i]);
            y0 = y0.min(n.y[i]);
            x1 = x1.max(n.x[i]);
            y1 = y1.max(n.y[i]);
        }
        self.quads.clear();
        self.leaves.clear();
        self.order.clear();
        self.order.extend(0..count as u32);
        self.scratch.resize(count, 0);
        let size = (x1 - x0).max(y1 - y0).max(1.) * 1.0001;
        self.quads.push(Quad { x0, y0, size, kids: [NONE; 4], start: 0, end: count as u32, leaf: true, ..Quad::default() });
        self.building.clear();
        self.building.push((0, 0));
        while let Some((q, depth)) = self.building.pop() {
            let p = self.quads[q as usize];
            let (s, e) = (p.start as usize, p.end as usize);
            if e - s <= LEAF_POINTS || depth >= MAX_DEPTH {
                self.leaves.push(q);
                continue;
            }
            // Count the points in each quadrant, then place them quadrant by quadrant.
            let h = p.size / 2.;
            let (mx, my) = (p.x0 + h, p.y0 + h);
            let quadrant = |i: u32| ((n.y[i as usize] >= my) as usize) * 2 + (n.x[i as usize] >= mx) as usize;
            let mut counts = [0usize; 4];
            for &i in &self.order[s..e] {
                counts[quadrant(i)] += 1;
            }
            let starts = [s, s + counts[0], s + counts[0] + counts[1], s + counts[0] + counts[1] + counts[2]];
            let mut at = starts;
            for k in s..e {
                let i = self.order[k];
                let c = quadrant(i);
                self.scratch[at[c]] = i;
                at[c] += 1;
            }
            self.order[s..e].copy_from_slice(&self.scratch[s..e]);
            self.quads[q as usize].leaf = false;
            for c in 0..4 {
                if counts[c] == 0 {
                    continue;
                }
                let kid = self.quads.len() as i32;
                self.quads.push(Quad {
                    x0: p.x0 + (c & 1) as f64 * h,
                    y0: p.y0 + (c >> 1) as f64 * h,
                    size: h,
                    kids: [NONE; 4],
                    start: starts[c] as u32,
                    end: (starts[c] + counts[c]) as u32,
                    leaf: true,
                    ..Quad::default()
                });
                self.quads[q as usize].kids[c] = kid;
                self.building.push((kid, depth + 1));
            }
        }
        self.px.clear();
        self.py.clear();
        self.px.extend(self.order.iter().map(|&i| n.x[i as usize]));
        self.py.extend(self.order.iter().map(|&i| n.y[i as usize]));
    }

    /// Adds the many-body force to every node's velocity.
    pub fn apply(&mut self, n: &mut Nodes, strength: f64, theta: f64, max_distance: f64, alpha: f64, random: &mut Lcg) {
        let count = n.len();
        if count == 0 || strength == 0. {
            return;
        }
        self.build(n);

        // Accumulate: children always come after their parent, so walk the quads backwards.
        for q in (0..self.quads.len()).rev() {
            let quad = self.quads[q];
            let (mut v, mut sx, mut sy) = (0., 0., 0.);
            if quad.leaf {
                let (s, e) = (quad.start as usize, quad.end as usize);
                if e > s {
                    for k in s..e {
                        sx += self.px[k];
                        sy += self.py[k];
                    }
                    let c = (e - s) as f64;
                    v = strength * c;
                    sx /= c;
                    sy /= c;
                }
            } else {
                let mut w = 0.;
                for &k in &quad.kids {
                    if k < 0 {
                        continue;
                    }
                    let kid = &self.quads[k as usize];
                    let a = kid.value.abs();
                    v += kid.value;
                    sx += a * kid.cx;
                    sy += a * kid.cy;
                    w += a;
                }
                if w > 0. {
                    sx /= w;
                    sy /= w;
                }
            }
            let quad = &mut self.quads[q];
            quad.value = v;
            quad.cx = sx;
            quad.cy = sy;
        }

        let theta2 = theta * theta;
        let max2 = if max_distance.is_infinite() { f64::INFINITY } else { max_distance * max_distance };
        for li in 0..self.leaves.len() {
            let leaf = self.quads[self.leaves[li] as usize];
            if leaf.end == leaf.start {
                continue;
            }
            // A quad acts as one body when it is far from every one of the leaf's points: from the box
            // around them, which is often much smaller than the leaf.
            let (mut bx0, mut by0, mut bx1, mut by1) = (f64::INFINITY, f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
            for k in leaf.start as usize..leaf.end as usize {
                bx0 = bx0.min(self.px[k]);
                by0 = by0.min(self.py[k]);
                bx1 = bx1.max(self.px[k]);
                by1 = by1.max(self.py[k]);
            }
            self.far_x.clear();
            self.far_y.clear();
            self.far_v.clear();
            self.near.clear();
            self.stack.clear();
            self.stack.push(0);
            while let Some(q) = self.stack.pop() {
                let quad = &self.quads[q as usize];
                if quad.value == 0. {
                    continue;
                }
                let dx = (bx0 - quad.cx).max(quad.cx - bx1).max(0.);
                let dy = (by0 - quad.cy).max(quad.cy - by1).max(0.);
                if quad.size * quad.size < (dx * dx + dy * dy) * theta2 {
                    self.far_x.push(quad.cx);
                    self.far_y.push(quad.cy);
                    self.far_v.push(quad.value);
                } else if quad.leaf {
                    self.near.push((quad.start, quad.end));
                } else {
                    for &k in &quad.kids {
                        if k >= 0 {
                            self.stack.push(k);
                        }
                    }
                }
            }

            for k in leaf.start as usize..leaf.end as usize {
                let (nx, ny) = (self.px[k], self.py[k]);
                // Branch-free, so it vectorizes. A far body is never within a pixel of the point, so the
                // clamp at 1 (rather than the near pairs' square root) only guards against dividing by 0.
                let (far_x, far_y, far_v) = (&self.far_x[..], &self.far_y[..], &self.far_v[..]);
                let (mut fx, mut fy) = (0., 0.);
                for f in 0..far_v.len() {
                    let x = far_x[f] - nx;
                    let y = far_y[f] - ny;
                    let l = (x * x + y * y).max(1.);
                    let s = if l < max2 { far_v[f] / l } else { 0. };
                    fx += x * s;
                    fy += y * s;
                }
                for &(s, e) in &self.near {
                    for j in s as usize..e as usize {
                        if j == k {
                            continue;
                        }
                        let mut x = self.px[j] - nx;
                        let mut y = self.py[j] - ny;
                        let mut l = x * x + y * y;
                        if l >= max2 {
                            continue;
                        }
                        if x == 0. {
                            x = random.jiggle();
                            l += x * x;
                        }
                        if y == 0. {
                            y = random.jiggle();
                            l += y * y;
                        }
                        if l < 1. {
                            l = l.sqrt();
                        }
                        fx += x * strength / l;
                        fy += y * strength / l;
                    }
                }
                let i = self.order[k] as usize;
                n.vx[i] += fx * alpha;
                n.vy[i] += fy * alpha;
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Collision

#[derive(Default)]
pub struct Collider {
    table: Vec<i32>,
    next: Vec<i32>,
    cell_x: Vec<i32>,
    cell_y: Vec<i32>,
    x: Vec<f64>,
    y: Vec<f64>,
}

fn hash(cx: i32, cy: i32, mask: usize) -> usize {
    ((cx.wrapping_mul(73856093) ^ cy.wrapping_mul(19349663)) as u32 as usize) & mask
}

impl Collider {
    pub fn apply(&mut self, n: &mut Nodes, padding: f64, strength: f64, random: &mut Lcg) {
        let count = n.len();
        if count < 2 {
            return;
        }
        let mut size = 1usize;
        while size < count * 2 {
            size <<= 1;
        }
        let mask = size - 1;
        self.table.clear();
        self.table.resize(size, NONE);
        for v in [&mut self.next, &mut self.cell_x, &mut self.cell_y] {
            v.resize(count, 0);
        }
        self.x.resize(count, 0.);
        self.y.resize(count, 0.);
        let max_r = n.r.iter().fold(0f64, |m, &r| m.max(r));
        let cell = (max_r * 2. + padding).max(1.);
        for i in 0..count {
            let x = n.x[i] + n.vx[i];
            let y = n.y[i] + n.vy[i];
            self.x[i] = x;
            self.y[i] = y;
            let cx = (x / cell).floor() as i32;
            let cy = (y / cell).floor() as i32;
            self.cell_x[i] = cx;
            self.cell_y[i] = cy;
            let h = hash(cx, cy, mask);
            self.next[i] = self.table[h];
            self.table[h] = i as i32;
        }
        for i in 0..count {
            let ra = n.r[i];
            for dx in -1..=1 {
                for dy in -1..=1 {
                    let tcx = self.cell_x[i].wrapping_add(dx);
                    let tcy = self.cell_y[i].wrapping_add(dy);
                    let mut j = self.table[hash(tcx, tcy, mask)];
                    while j >= 0 {
                        let ju = j as usize;
                        // Buckets list points newest-first (strictly descending), so nothing <= i remains.
                        if ju <= i {
                            break;
                        }
                        j = self.next[ju];
                        // Only true neighbors (hash buckets can mix cells).
                        if self.cell_x[ju] != tcx || self.cell_y[ju] != tcy {
                            continue;
                        }
                        let rb = n.r[ju];
                        let r = ra + rb + padding;
                        let mut x = self.x[i] - self.x[ju];
                        let mut y = self.y[i] - self.y[ju];
                        let mut l = x * x + y * y;
                        if l >= r * r {
                            continue;
                        }
                        if x == 0. {
                            x = random.jiggle();
                            l += x * x;
                        }
                        if y == 0. {
                            y = random.jiggle();
                            l += y * y;
                        }
                        l = l.sqrt();
                        l = (r - l) / l * strength;
                        let (r2a, r2b) = (ra * ra, rb * rb);
                        let wa = if r2a + r2b > 0. { r2b / (r2a + r2b) } else { 0.5 };
                        x *= l;
                        y *= l;
                        n.vx[i] += x * wa;
                        n.vy[i] += y * wa;
                        n.vx[ju] -= x * (1. - wa);
                        n.vy[ju] -= y * (1. - wa);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chain(n: usize) -> (Nodes, Vec<(u32, u32)>) {
        let mut nodes = Nodes::default();
        nodes.resize(n);
        for i in 0..n {
            // A phyllotaxis spiral, as the engine seeds new nodes.
            let radius = 10. * (0.5 + i as f64).sqrt();
            let angle = i as f64 * std::f64::consts::PI * (3. - 5f64.sqrt());
            nodes.x[i] = radius * angle.cos();
            nodes.y[i] = radius * angle.sin();
            nodes.r[i] = 14.;
        }
        (nodes, (1..n as u32).map(|i| (i - 1, i)).collect())
    }

    /// A random tree of `n` nodes on the spiral: each node links to an earlier one.
    fn random_tree(n: usize, seed: u32) -> (Nodes, Vec<(u32, u32)>) {
        let (nodes, _) = chain(n);
        let mut random = Lcg::new(seed);
        let links = (1..n as u32).map(|i| (((random.next() * i as f64) as u32).min(i - 1), i)).collect();
        (nodes, links)
    }

    /// How long a tick and each of its forces take on a 13,000-node tree (the size of VivaGraphJS's
    /// "Languages of the world"). A measurement, not a check:
    /// `cargo test --release tick_time -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn tick_time() {
        let n = 13_090;
        let (mut nodes, links) = random_tree(n, 3);
        let mut sim = Simulation::default();
        sim.set_graph(n, &links, &[]);
        let ticks = 30;
        let time = |f: &mut dyn FnMut()| {
            let t = std::time::Instant::now();
            for _ in 0..ticks {
                f();
            }
            t.elapsed().as_secs_f64() * 1000. / ticks as f64
        };
        let tick = time(&mut || sim.tick(&mut nodes, 1));
        let c = sim.config;
        let mut random = Lcg::new(1);
        let links_ms = time(&mut || sim.apply_links(&mut nodes));
        let body = time(&mut || sim.many_body.apply(&mut nodes, c.charge, c.theta, c.charge_distance_max, 0.1, &mut random));
        let collide = time(&mut || sim.collider.apply(&mut nodes, c.collide_padding, 0.7, &mut random));
        println!("TICK {n} nodes: {tick:.2} ms · links {links_ms:.2} · many-body {body:.2} · collide {collide:.2}");
    }

    /// Barnes–Hut's many-body force against the exact sum over every pair, on a tree laid out part way:
    /// the error over all nodes stays small.
    #[test]
    fn many_body_is_close_to_the_exact_force() {
        let n = 3000;
        let (mut nodes, links) = random_tree(n, 5);
        let mut sim = Simulation::default();
        sim.set_graph(n, &links, &[]);
        sim.tick(&mut nodes, 40);
        let strength = sim.config.charge;
        let mut approx = nodes.clone();
        approx.vx.fill(0.);
        approx.vy.fill(0.);
        ManyBody::default().apply(&mut approx, strength, 0.9, f64::INFINITY, 1., &mut Lcg::new(1));
        let (mut err, mut norm) = (0., 0.);
        for i in 0..n {
            let (mut fx, mut fy) = (0., 0.);
            for j in 0..n {
                if i != j {
                    let (x, y) = (nodes.x[j] - nodes.x[i], nodes.y[j] - nodes.y[i]);
                    let l = (x * x + y * y).max(1.);
                    fx += x * strength / l;
                    fy += y * strength / l;
                }
            }
            err += (approx.vx[i] - fx).powi(2) + (approx.vy[i] - fy).powi(2);
            norm += fx * fx + fy * fy;
        }
        let rel = (err / norm).sqrt();
        println!("many-body relative error {rel:.4}");
        assert!(rel < 0.02, "relative error {rel}");
    }

    #[test]
    fn cools_down_and_stops() {
        let (mut nodes, links) = chain(30);
        let mut sim = Simulation::default();
        sim.set_graph(30, &links, &[]);
        let mut ticks = 0;
        while sim.running() && ticks < 1000 {
            sim.tick(&mut nodes, 1);
            ticks += 1;
        }
        assert!(!sim.running());
        assert!(ticks < 400, "{ticks} ticks");
    }

    #[test]
    fn keeps_nodes_apart_and_linked_nodes_close() {
        let (mut nodes, links) = chain(40);
        let mut sim = Simulation::default();
        sim.set_graph(40, &links, &[]);
        sim.tick(&mut nodes, 400);
        let d = |a: usize, b: usize| ((nodes.x[a] - nodes.x[b]).powi(2) + (nodes.y[a] - nodes.y[b]).powi(2)).sqrt();
        for i in 0..40 {
            for j in i + 1..40 {
                assert!(d(i, j) > 14., "nodes {i} and {j} overlap: {}", d(i, j));
            }
        }
        let linked = (1..40).map(|i| d(i - 1, i)).sum::<f64>() / 39.;
        assert!(linked < 200., "linked nodes {linked} apart");
    }

    #[test]
    fn pinned_nodes_stay() {
        let (mut nodes, links) = chain(10);
        nodes.fx[3] = 500.;
        nodes.fy[3] = -20.;
        let mut sim = Simulation::default();
        sim.set_graph(10, &links, &[]);
        sim.tick(&mut nodes, 50);
        assert_eq!((nodes.x[3], nodes.y[3]), (500., -20.));
    }

    #[test]
    fn survives_coincident_and_bad_positions() {
        let mut nodes = Nodes::default();
        nodes.resize(50);
        nodes.r.iter_mut().for_each(|r| *r = 10.);
        nodes.x[7] = f64::NAN;
        let mut sim = Simulation::default();
        sim.set_graph(50, &[(0, 1), (1, 99)], &[0; 50]);
        sim.tick(&mut nodes, 200);
        assert!(nodes.x.iter().chain(&nodes.y).all(|v| v.is_finite()));
        let spread = nodes.x.iter().fold(0f64, |m, &x| m.max(x.abs()));
        assert!(spread > 10., "everything stayed at one point");
    }

    #[test]
    fn groups_pull_together() {
        let (mut nodes, _) = chain(40);
        let groups: Vec<i32> = (0..40).map(|i| (i % 2) as i32).collect();
        let mut sim = Simulation::new(Config { group_strength: 0.5, ..Config::default() });
        sim.set_graph(40, &[], &groups);
        sim.tick(&mut nodes, 300);
        let centroid = |g: usize| {
            let idx: Vec<usize> = (0..40).filter(|i| i % 2 == g).collect();
            let n = idx.len() as f64;
            (idx.iter().map(|&i| nodes.x[i]).sum::<f64>() / n, idx.iter().map(|&i| nodes.y[i]).sum::<f64>() / n)
        };
        let spread = |g: usize| {
            let (cx, cy) = centroid(g);
            (0..40).filter(|i| i % 2 == g).map(|i| ((nodes.x[i] - cx).powi(2) + (nodes.y[i] - cy).powi(2)).sqrt()).sum::<f64>() / 20.
        };
        let (a, b) = (centroid(0), centroid(1));
        let between = ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt();
        assert!(between > spread(0) * 0.5, "groups did not separate: {between} vs {}", spread(0));
    }

    #[test]
    fn a_big_graph_ticks_fast() {
        let n = 1500;
        let (mut nodes, mut links) = chain(n);
        let mut s = 12345u32;
        for i in 0..n as u32 {
            s = s.wrapping_mul(1664525).wrapping_add(1013904223);
            links.push((i, s % (i + 1)));
        }
        let mut sim = Simulation::default();
        sim.set_graph(n, &links, &[]);
        sim.tick(&mut nodes, 5); // warm up
        let start = std::time::Instant::now();
        sim.tick(&mut nodes, 50);
        let per = start.elapsed().as_secs_f64() * 1e3 / 50.;
        println!("1500 nodes / {} links: {per:.3} ms per tick", links.len());
        assert!(nodes.x.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn shrinking_nodes_skips_out_of_bounds_links() {
        let (mut nodes, links) = chain(20);
        let mut sim = Simulation::default();
        sim.set_graph(20, &links, &[]);
        nodes.resize(5);
        sim.tick(&mut nodes, 10);
        assert!(nodes.x.iter().chain(&nodes.y).all(|v| v.is_finite()));
    }

    #[test]
    fn overflow_and_sparse_group_ids_are_ignored_safely() {
        let (mut nodes, links) = chain(10);
        let mut sim = Simulation::default();
        sim.set_graph(10, &links, &[0, i32::MAX, 1_000_000_000, -5, 0, 1, 10, 999, -1, 0]);
        sim.tick(&mut nodes, 20);
        assert!(nodes.x.iter().chain(&nodes.y).all(|v| v.is_finite()));
    }

    #[test]
    fn single_nan_node_does_not_poison_healthy_nodes_and_repairs_bad_pin() {
        let mut nodes = Nodes::default();
        nodes.resize(6);
        for i in 0..6 {
            nodes.x[i] = 1000. + i as f64 * 100.;
            nodes.y[i] = 1000.;
            nodes.r[i] = 10.;
        }
        nodes.fx[2] = 1200.;
        nodes.fy[2] = 1000.;
        nodes.x[4] = f64::NAN;
        let mut sim = Simulation::default();
        sim.set_graph(6, &[(0, 1), (1, 2), (2, 3), (3, 4), (4, 5)], &[]);
        sim.tick(&mut nodes, 1);
        assert!(nodes.x.iter().chain(&nodes.y).all(|v| v.is_finite()));
        assert!(sim.moved_pins().is_empty());
        assert_eq!((nodes.x[2], nodes.y[2]), (1200., 1000.));
        for i in [0, 1, 3, 5] {
            assert!(nodes.x[i] > 500. && nodes.y[i] > 500., "healthy node {i} was poisoned: ({}, {})", nodes.x[i], nodes.y[i]);
        }

        // Now corrupt node 2's pin while x/y are finite: must repair and record pin 2.
        nodes.fx[2] = f64::INFINITY;
        sim.tick(&mut nodes, 1);
        assert_eq!(sim.moved_pins(), &[2]);
        assert!(nodes.fx[2].is_finite() && nodes.fy[2].is_finite());
        assert_eq!((nodes.fx[2], nodes.fy[2]), (nodes.x[2], nodes.y[2]));
    }
}
