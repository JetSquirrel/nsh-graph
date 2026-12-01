/**
 * A force-directed layout in the manner of d3-force: link springs, Barnes–Hut many-body repulsion, circle
 * collision on a spatial hash, gravity toward the origin and an optional pull of each group toward its
 * centroid. Velocities decay every tick and the whole system cools with `alpha`, so it settles and stops.
 *
 * Pure TypeScript with no NSH imports: it runs (and is tested) anywhere.
 */
import { nativeBackend, type NativeBackend, type NativeForceLayout } from "./native";
import { Collider, ManyBody } from "./quadtree";
import type { ForceConfig } from "./types";

export interface SimNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  /** A fixed position (pinned or dragged); null lets the forces move the node. */
  fx: number | null;
  fy: number | null;
  /** Radius in points, for collision and link length. */
  r: number;
  /** Group id for clustering, or null. */
  group: string | null;
}

export interface SimLink {
  source: number;
  target: number;
}

const sqrt = Math.sqrt;

export const DEFAULT_FORCE: ForceConfig = {
  linkDistance: 90,
  charge: -320,
  theta: 0.9,
  chargeDistanceMax: Infinity,
  collidePadding: 10,
  gravity: 0.04,
  groupStrength: 0.12,
  velocityDecay: 0.4,
  alphaDecay: 1 - Math.pow(0.001, 1 / 300),
  alphaMin: 0.001,
};

/** A small deterministic generator, so layouts are reproducible (and testable). */
export function lcg(seed = 1) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------
// The simulation

export class ForceSimulation {
  nodes: SimNode[] = [];
  /** The links `setGraph` was given, by their ends only: link k joins nodes `ends[2k]` and `ends[2k + 1]`. */
  private ends: Uint32Array = new Uint32Array(0);
  config: ForceConfig;
  alpha = 1;
  /** A cooling rate for this settle only (see `start`), in place of `config.alphaDecay`; null: the config's. */
  private settleDecay: number | null = null;
  /** Kept above zero while a node is dragged, so the layout stays warm around it. */
  alphaTarget = 0;

  private random = lcg(7);
  private manyBody = new ManyBody();
  private collider = new Collider();
  private jiggler = () => this.jiggle();
  /** Per link: its ends' node indices, strength and bias, read by the link force every tick. */
  private linkSource = new Int32Array(0);
  private linkTarget = new Int32Array(0);
  private linkStrength = new Float64Array(0);
  private linkBias = new Float64Array(0);
  /** Per node: dense group index (-1 for none) and reusable scratch arrays for TS `applyGroups`. */
  private nodeGroup = new Int32Array(0);
  private groupCount = 0;
  private groupSumX = new Float64Array(0);
  private groupSumY = new Float64Array(0);
  private groupSize = new Int32Array(0);
  /** The Rust layout the ticks run on, when `setNativeBackend` registered one; null runs them here. */
  private native: NativeForceLayout | null = null;
  private state = new Float64Array(0);
  private updateBuf = new Float64Array(0);
  private patchBuf = new Float64Array(0);
  /**
   * Whether the Rust layout keeps the nodes' state between ticks (a backend with `run`): JS then sends
   * only what it changed (`changed`, `changedAll`) and reads back positions, instead of copying every
   * node's state both ways each tick.
   */
  private kept = false;
  /** What JS changed since the last tick: every node (1; 2: their velocities start over too), and some. */
  private pendingAll: 0 | 1 | 2 = 0;
  private pending = new Set<number>();
  /** The last `run`'s result, and whether the nodes have not been given its positions yet (`sync`). */
  private lastRun: Uint8Array | null = null;
  private unsynced = false;
  /**
   * The last tick's result while no node changed in JS since: x, y per node, as the Rust painter's
   * `setPositions` takes them, so a frame does not pack the positions again. Null otherwise.
   */
  positions: Uint8Array | null = null;

  /** `native` overrides the backend `setNativeBackend` registered (null: TypeScript). */
  constructor(config: Partial<ForceConfig> = {}, native: NativeBackend | null = nativeBackend()) {
    this.config = { ...DEFAULT_FORCE, ...config };
    if (native) {
      this.native = new native.ForceLayout();
      this.kept =
        typeof this.native.run === "function" &&
        typeof this.native.load === "function" &&
        typeof this.native.update === "function" &&
        typeof this.native.patch === "function";
      this.pushConfig();
    }
  }

  /** Whether the ticks run in Rust. */
  get isNative(): boolean {
    return this.native !== null;
  }

  private pushConfig() {
    const c = this.config;
    this.native?.setConfig([
      c.linkDistance, c.charge, c.theta, c.chargeDistanceMax, c.collidePadding,
      c.gravity, c.groupStrength, c.velocityDecay, this.settleDecay ?? c.alphaDecay, c.alphaMin,
    ]);
  }

  /** The links, made anew on each read: the simulation keeps only their ends. */
  get links(): SimLink[] {
    const ends = this.ends;
    const links = new Array<SimLink>(ends.length >> 1);
    for (let k = 0; k < links.length; k++) links[k] = { source: ends[2 * k], target: ends[2 * k + 1] };
    return links;
  }

  /**
   * Replaces the nodes and links. Node objects are used as given, so their positions carry over. The links can
   * be given as their ends, link k joining nodes `links[2k]` and `links[2k + 1]`: no object per link (the
   * simulation keeps that array). Links to a node that isn't there are left out.
   */
  setGraph(nodes: SimNode[], links: readonly SimLink[] | Uint32Array) {
    // The velocities live in Rust between ticks: bring them back to the nodes first, so the ones that stay
    // keep moving as they were (as they do in TypeScript), unless JS explicitly requested a velocity reset.
    if (this.kept && this.pendingAll !== 2) this.pullVelocities();
    this.nodes = nodes;
    const ends = links instanceof Uint32Array ? links : packLinks(links);
    this.ends = ends;
    if (this.native) {
      this.pushGraph();
      if (this.kept) this.loadState();
      return;
    }
    const n = nodes.length;
    const count = new Int32Array(n);
    const total = ends.length >> 1;
    let m = 0;
    for (let i = 0; i < total; i++) {
      const s = ends[2 * i];
      const t = ends[2 * i + 1];
      if (!(s < n && t < n)) continue;
      count[s]++;
      count[t]++;
      m++;
    }
    this.linkSource = new Int32Array(m);
    this.linkTarget = new Int32Array(m);
    this.linkStrength = new Float64Array(m);
    this.linkBias = new Float64Array(m);
    for (let i = 0, k = 0; i < total; i++) {
      const s = ends[2 * i];
      const t = ends[2 * i + 1];
      if (!(s < n && t < n)) continue;
      this.linkSource[k] = s;
      this.linkTarget[k] = t;
      const cs = count[s];
      const ct = count[t];
      this.linkStrength[k] = 1 / Math.max(1, Math.min(cs, ct));
      this.linkBias[k] = cs / Math.max(1, cs + ct);
      k++;
    }
    if (this.nodeGroup.length < n) this.nodeGroup = new Int32Array(n);
    const ng = this.nodeGroup;
    const gIndex = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      const g = nodes[i].group;
      if (g === null) {
        ng[i] = -1;
      } else {
        let idx = gIndex.get(g);
        if (idx === undefined) gIndex.set(g, (idx = gIndex.size));
        ng[i] = idx;
      }
    }
    this.groupCount = gIndex.size;
    if (this.groupSumX.length < this.groupCount) {
      this.groupSumX = new Float64Array(this.groupCount);
      this.groupSumY = new Float64Array(this.groupCount);
      this.groupSize = new Int32Array(this.groupCount);
    }
  }

  setConfig(config: Partial<ForceConfig>) {
    this.config = { ...this.config, ...config };
    if (config.alphaDecay !== undefined) this.settleDecay = null;
    this.pushConfig();
  }

  /**
   * Frees the underlying Rust `ForceLayout` instance early (important on WebAssembly and mobile where
   * native linear memory is invisible to JS GC). Idempotent; falls back to TypeScript if used afterwards.
   */
  dispose() {
    if (this.native === null) return;
    const native = this.native;
    this.native = null;
    this.kept = false;
    this.lastRun = null;
    this.unsynced = false;
    this.positions = null;
    this.pendingAll = 0;
    this.pending.clear();
    native.dispose?.();
    if (this.nodes.length > 0) this.setGraph(this.nodes, this.ends);
  }

  /** Hands the links and groups to the Rust layout (groups as indices). */
  private pushGraph() {
    const nodes = this.nodes;
    const n = nodes.length;
    const ends = this.ends;
    const total = ends.length >> 1;
    let valid = 0;
    for (let i = 0; i < total; i++) if (ends[2 * i] < n && ends[2 * i + 1] < n) valid++;
    // Sent as they are when every link is between nodes that are there (as from the engine); else the rest.
    let links = ends;
    if (valid < total) {
      links = new Uint32Array(valid * 2);
      for (let i = 0, m = 0; i < total; i++) {
        const s = ends[2 * i];
        const t = ends[2 * i + 1];
        if (!(s < n && t < n)) continue;
        links[m * 2] = s;
        links[m * 2 + 1] = t;
        m++;
      }
    }
    const groups = new Int32Array(n);
    const index = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      const group = nodes[i].group;
      if (group === null) {
        groups[i] = -1;
        continue;
      }
      let g = index.get(group);
      if (g === undefined) index.set(group, (g = index.size));
      groups[i] = g;
    }
    this.native!.setGraph(n, new Uint8Array(links.buffer, links.byteOffset, links.byteLength), new Uint8Array(groups.buffer));
  }

  /**
   * Node i's position, pin or radius was changed in JS since the last tick (a drag, a pin): with the Rust
   * layout keeping the state, it goes over before the next tick. Nothing to do in TypeScript.
   */
  changed(i: number) {
    if (!this.kept) return;
    this.pending.add(i);
    this.positions = null;
  }

  /**
   * Every node may have changed in JS since the last tick (a layout jumped or tweened them, their radii
   * changed). With `resetVelocity` their velocities start over at 0, as when the engine zeroes `vx`/`vy`.
   */
  changedAll(resetVelocity = false) {
    if (!this.kept) return;
    // JS positions are now authoritative for all nodes: discard any unsynced native positions.
    this.unsynced = false;
    this.lastRun = null;
    this.pending.clear();
    this.pendingAll = resetVelocity ? 2 : (Math.max(this.pendingAll, 1) as 1 | 2);
    this.positions = null;
  }

  /** Gives the nodes the positions of ticks run with `sync` false, without clobbering pending JS edits. */
  sync() {
    if (!this.unsynced || !this.lastRun) return;
    this.unsynced = false;
    const bytes = this.lastRun;
    this.lastRun = null;
    if (this.pendingAll !== 0) return;
    this.readRun(bytes, this.pending.size > 0 ? this.pending : null);
  }

  /** The whole state to the Rust layout, after `setGraph`. */
  private loadState() {
    // `var`s in the copying loops, for QuickJS: see the note in quadtree.ts.
    var nodes = this.nodes, n = nodes.length, i = 0, b = 0, node: SimNode;
    if (this.state.length < n * 7) this.state = new Float64Array(n * 7);
    var s = this.state;
    for (i = 0; i < n; i++) {
      node = nodes[i];
      b = i * 7;
      s[b] = node.x;
      s[b + 1] = node.y;
      s[b + 2] = node.vx;
      s[b + 3] = node.vy;
      s[b + 4] = node.fx ?? NaN;
      s[b + 5] = node.fy ?? NaN;
      s[b + 6] = node.r;
    }
    this.native!.load!(new Uint8Array(s.buffer, 0, n * 7 * 8));
    this.pendingAll = 0;
    this.pending.clear();
    this.lastRun = null;
    this.unsynced = false;
    this.positions = null;
  }

  /** The velocities Rust kept, onto the nodes it has (before `setGraph` replaces them). */
  private pullVelocities() {
    this.sync();
    var nodes = this.nodes, n = nodes.length, i = 0;
    if (n === 0 || !this.native!.velocities) return;
    const bytes = this.native!.velocities();
    if (bytes.byteLength < n * 16) return;
    var v = f64View(bytes, n * 2);
    for (i = 0; i < n; i++) {
      nodes[i].vx = v[i * 2];
      nodes[i].vy = v[i * 2 + 1];
    }
  }

  /** What JS changed since the last tick, to the Rust layout. */
  private flush() {
    var nodes = this.nodes, n = nodes.length, i = 0, b = 0, node: SimNode;
    if (this.pendingAll !== 0) {
      if (this.updateBuf.length < n * 5) this.updateBuf = new Float64Array(n * 5);
      var s = this.updateBuf;
      for (i = 0; i < n; i++) {
        node = nodes[i];
        b = i * 5;
        s[b] = node.x;
        s[b + 1] = node.y;
        s[b + 2] = node.fx ?? NaN;
        s[b + 3] = node.fy ?? NaN;
        s[b + 4] = node.r;
      }
      this.native!.update!(new Uint8Array(s.buffer, 0, n * 5 * 8), this.pendingAll === 2 ? 1 : 0);
    } else if (this.pending.size > 0) {
      const need = this.pending.size * 6;
      if (this.patchBuf.length < need) this.patchBuf = new Float64Array(need);
      var p = this.patchBuf;
      b = 0;
      for (const j of this.pending) {
        node = nodes[j];
        if (!node) continue;
        p[b] = j;
        p[b + 1] = node.x;
        p[b + 2] = node.y;
        p[b + 3] = node.fx ?? NaN;
        p[b + 4] = node.fy ?? NaN;
        p[b + 5] = node.r;
        b += 6;
      }
      this.native!.patch!(new Uint8Array(p.buffer, 0, b * 8));
    }
    this.pendingAll = 0;
    this.pending.clear();
  }

  /** Validates a `ForceLayout.run` output buffer and returns its f64 view. */
  private validateRun(bytes: Uint8Array): Float64Array {
    const n = this.nodes.length;
    if (bytes.byteLength % 8 !== 0 || bytes.byteLength < (n * 2 + 2) * 8) {
      throw new Error(`ForceLayout.run returned ${bytes.byteLength} bytes for ${n} nodes`);
    }
    const out = f64View(bytes, bytes.byteLength / 8);
    const moved = out[n * 2 + 1];
    if (!Number.isInteger(moved) || moved < 0 || n * 2 + 2 + moved * 3 > out.length) {
      throw new Error(`ForceLayout.run returned invalid moved pin count ${moved} in ${bytes.byteLength} bytes for ${n} nodes`);
    }
    return out;
  }

  /** `run`'s result onto the nodes: positions, alpha, and the pins the tick moved. */
  private readRun(bytes: Uint8Array, skip: ReadonlySet<number> | null = null) {
    var nodes = this.nodes, n = nodes.length, i = 0, idx = 0, node: SimNode;
    var out = this.validateRun(bytes);
    for (i = 0; i < n; i++) {
      if (skip !== null && skip.has(i)) continue;
      node = nodes[i];
      node.x = out[i * 2];
      node.y = out[i * 2 + 1];
    }
    this.alpha = out[n * 2];
    var moved = out[n * 2 + 1], b = n * 2 + 2, fx = 0, fy = 0;
    for (i = 0; i < moved; i++, b += 3) {
      idx = out[b];
      if (skip !== null && skip.has(idx)) continue;
      node = nodes[idx];
      if (!node) continue;
      fx = out[b + 1];
      fy = out[b + 2];
      if (node.fx !== null && !Number.isNaN(fx)) node.fx = fx;
      if (node.fy !== null && !Number.isNaN(fy)) node.fy = fy;
    }
  }

  /** `iterations` ticks on the state the Rust layout keeps; the nodes get the positions unless `sync` is false. */
  private tickKept(iterations: number, sync: boolean) {
    this.flush();
    const bytes = this.native!.run!(iterations, this.alpha, this.alphaTarget);
    const out = this.validateRun(bytes);
    this.lastRun = bytes;
    // The alpha is needed now (it says whether to tick again); positions can wait for `sync`.
    this.alpha = out[this.nodes.length * 2];
    this.unsynced = true;
    if (sync) this.sync();
    this.positions = bytes;
  }

  /** `iterations` ticks in Rust: the nodes' state goes over in one buffer and comes back in another. */
  private tickNative(iterations: number) {
    // `var`s in the copying loops, for QuickJS: see the note in quadtree.ts.
    var nodes = this.nodes, n = nodes.length, i = 0, b = 0, node: SimNode;
    if (this.state.length < n * 7) this.state = new Float64Array(n * 7);
    var s = this.state;
    for (i = 0; i < n; i++) {
      node = nodes[i];
      b = i * 7;
      s[b] = node.x;
      s[b + 1] = node.y;
      s[b + 2] = node.vx;
      s[b + 3] = node.vy;
      s[b + 4] = node.fx ?? NaN;
      s[b + 5] = node.fy ?? NaN;
      s[b + 6] = node.r;
    }
    const bytes = this.native!.tick(new Uint8Array(s.buffer, 0, n * 7 * 8), iterations, this.alpha, this.alphaTarget);
    if (bytes.byteLength % 8 !== 0 || bytes.byteLength < (n * 6 + 1) * 8) {
      throw new Error(`ForceLayout.tick returned ${bytes.byteLength} bytes for ${n} nodes`);
    }
    var out = f64View(bytes, n * 6 + 1);
    for (i = 0; i < n; i++) {
      node = nodes[i];
      b = i * 6;
      node.x = out[b];
      node.y = out[b + 1];
      node.vx = out[b + 2];
      node.vy = out[b + 3];
      if (node.fx !== null && !Number.isNaN(out[b + 4])) node.fx = out[b + 4];
      if (node.fy !== null && !Number.isNaN(out[b + 5])) node.fy = out[b + 5];
    }
    this.alpha = out[n * 6];
  }

  /** Whether another tick would still move things. */
  get running(): boolean {
    return this.alpha >= this.config.alphaMin || this.alphaTarget > 0;
  }

  /** Warms the layout back up (to at least `alpha`), cooling at the config's rate again. */
  reheat(alpha = 1) {
    this.alpha = Math.max(this.alpha, alpha);
    this.useDecay(null);
  }

  /**
   * Starts a settle at exactly `alpha` (lower than now, too: for positions that only need polishing), cooling
   * at `decay` instead of the config's rate until the next `reheat` or `start`.
   */
  start(alpha: number, decay: number | null = null) {
    this.alpha = alpha;
    this.useDecay(decay);
  }

  private useDecay(decay: number | null) {
    if (decay === this.settleDecay) return;
    this.settleDecay = decay;
    this.pushConfig();
  }

  stop() {
    this.alpha = 0;
    this.alphaTarget = 0;
  }

  /**
   * Advances `iterations` ticks. With the Rust layout and `sync` false, the nodes keep their positions
   * until `sync()` (for loops of ticks that only look at `alpha` in between).
   */
  tick(iterations = 1, sync = true) {
    if (this.kept) return this.tickKept(iterations, sync);
    if (this.native) return this.tickNative(iterations);
    const c = this.config;
    for (let k = 0; k < iterations; k++) {
      this.alpha += (this.alphaTarget - this.alpha) * (this.settleDecay ?? c.alphaDecay);
      if (this.nodes.length === 0) continue;
      this.sanitize();
      this.applyLinks();
      this.applyCharge();
      this.applyGravity();
      if (c.groupStrength > 0) this.applyGroups();
      this.applyCollide();
      this.integrate();
    }
  }

  // The per-node and per-link loops below use `var`s, for QuickJS: see the note in quadtree.ts.

  /** Repairs non-finite node state before forces run so one bad node cannot poison healthy nodes. */
  private sanitize() {
    var nodes = this.nodes, count = nodes.length, i = 0, n: SimNode;
    var fxPinned = false, fyPinned = false, pinBad = false;
    for (i = 0; i < count; i++) {
      n = nodes[i];
      if (n.r - n.r !== 0 || n.r < 0) n.r = 0;
      if (n.vx - n.vx !== 0) n.vx = 0;
      if (n.vy - n.vy !== 0) n.vy = 0;
      fxPinned = n.fx !== null;
      fyPinned = n.fy !== null;
      pinBad = (fxPinned && n.fx! - n.fx! !== 0) || (fyPinned && n.fy! - n.fy! !== 0);
      if (n.x - n.x !== 0 || n.y - n.y !== 0 || pinBad) {
        if (!pinBad) {
          if (n.x - n.x !== 0 && fxPinned) n.x = n.fx!;
          if (n.y - n.y !== 0 && fyPinned) n.y = n.fy!;
        }
        if (pinBad || n.x - n.x !== 0 || n.y - n.y !== 0) {
          n.x = (this.random() - 0.5) * 100;
          n.y = (this.random() - 0.5) * 100;
          n.vx = 0;
          n.vy = 0;
          if (fxPinned) n.fx = n.x;
          if (fyPinned) n.fy = n.y;
        }
      }
    }
  }

  /** Moves the nodes by their decayed velocities (pinned ones stay on their pins). */
  private integrate() {
    var nodes = this.nodes, count = nodes.length, keep = 1 - this.config.velocityDecay;
    var i = 0, x = 0, y = 0, v = 0, pin: number | null = null, n: SimNode;
    for (i = 0; i < count; i++) {
      n = nodes[i];
      pin = n.fx;
      if (pin !== null) {
        x = pin;
        n.vx = 0;
      } else {
        v = n.vx * keep;
        n.vx = v;
        x = n.x + v;
      }
      n.x = x;
      pin = n.fy;
      if (pin !== null) {
        y = pin;
        n.vy = 0;
      } else {
        v = n.vy * keep;
        n.vy = v;
        y = n.y + v;
      }
      n.y = y;
      // One bad number would spread to every node through the forces: put the node back instead.
      // (x - x is 0 for every finite x, NaN for NaN and ±Infinity: a test without a call.)
      if (x - x !== 0 || y - y !== 0) {
        n.x = (this.random() - 0.5) * 100;
        n.y = (this.random() - 0.5) * 100;
        n.vx = n.vy = 0;
        if (n.fx !== null) n.fx = n.x;
        if (n.fy !== null) n.fy = n.y;
      }
    }
  }

  private jiggle() {
    return (this.random() - 0.5 || 0.5) * 1e-6;
  }

  private applyLinks() {
    var nodes = this.nodes, alpha = this.alpha, base = this.config.linkDistance;
    var source = this.linkSource, target = this.linkTarget, strength = this.linkStrength, bias = this.linkBias;
    var count = source.length, i = 0, x = 0, y = 0, l = 0, b = 0, s: SimNode, t: SimNode;
    for (i = 0; i < count; i++) {
      s = nodes[source[i]];
      t = nodes[target[i]];
      if (s === t) continue;
      x = t.x + t.vx - s.x - s.vx || this.jiggle();
      y = t.y + t.vy - s.y - s.vy || this.jiggle();
      l = sqrt(x * x + y * y) || 1e-6;
      l = ((l - (base + (s.r + t.r) * 0.5)) / l) * alpha * strength[i];
      x *= l;
      y *= l;
      b = bias[i];
      t.vx -= x * b;
      t.vy -= y * b;
      s.vx += x * (1 - b);
      s.vy += y * (1 - b);
    }
  }

  /**
   * The Barnes–Hut accuracy used: `theta` up to 300 nodes, coarser beyond (+0.25 per doubling, at most 1.5).
   * Far-field repulsion barely shapes a layout, and on QuickJS the many-body force is most of a tick.
   */
  effectiveTheta(): number {
    const n = this.nodes.length;
    const theta = this.config.theta;
    return n <= 300 ? theta : Math.min(Math.max(theta, 1.5), theta + 0.25 * Math.log2(n / 300));
  }

  private applyCharge() {
    const c = this.config;
    this.manyBody.apply(this.nodes, c.charge, this.effectiveTheta(), c.chargeDistanceMax, this.alpha, this.jiggler);
  }

  private applyGravity() {
    var g = this.config.gravity * this.alpha;
    if (g === 0) return;
    var nodes = this.nodes, count = nodes.length, i = 0, n: SimNode;
    for (i = 0; i < count; i++) {
      n = nodes[i];
      n.vx -= n.x * g;
      n.vy -= n.y * g;
    }
  }

  private applyGroups() {
    var gCount = this.groupCount;
    if (gCount === 0) return;
    var nodes = this.nodes, count = nodes.length, groups = this.nodeGroup;
    var sx = this.groupSumX, sy = this.groupSumY, gn = this.groupSize;
    var i = 0, g = 0, c = 0, n: SimNode;
    for (i = 0; i < gCount; i++) {
      sx[i] = 0;
      sy[i] = 0;
      gn[i] = 0;
    }
    for (i = 0; i < count; i++) {
      g = groups[i];
      if (g < 0) continue;
      n = nodes[i];
      sx[g] += n.x;
      sy[g] += n.y;
      gn[g]++;
    }
    var k = this.config.groupStrength * this.alpha;
    for (i = 0; i < count; i++) {
      g = groups[i];
      if (g < 0) continue;
      c = gn[g];
      if (c < 2) continue;
      n = nodes[i];
      n.vx += (sx[g] / c - n.x) * k;
      n.vy += (sy[g] / c - n.y) * k;
    }
  }

  private applyCollide() {
    this.collider.apply(this.nodes, this.config.collidePadding, 0.7, this.jiggler);
  }
}

/** Where the i-th node without a position starts: d3's phyllotaxis spiral around `(cx, cy)`. */
export function phyllotaxis(i: number, cx = 0, cy = 0, spacing = 10): { x: number; y: number } {
  const radius = spacing * Math.sqrt(0.5 + i);
  const angle = i * Math.PI * (3 - Math.sqrt(5));
  return { x: cx + radius * Math.cos(angle), y: cy + radius * Math.sin(angle) };
}

/** The first `count` f64 of a buffer from Rust (copied when its offset is not a multiple of 8, as a Float64Array needs). */
function f64View(bytes: Uint8Array, count: number): Float64Array {
  const aligned = bytes.byteOffset % 8 === 0 ? bytes : bytes.slice();
  return new Float64Array(aligned.buffer, aligned.byteOffset, count);
}

/** Links as their ends; an end that is no node index (negative, fractional, NaN) becomes one no node has. */
function packLinks(links: readonly SimLink[]): Uint32Array {
  const ends = new Uint32Array(links.length * 2);
  const end = (v: number) => (Number.isInteger(v) && v >= 0 && v < 0xffffffff ? v : 0xffffffff);
  for (let k = 0; k < links.length; k++) {
    ends[2 * k] = end(links[k].source);
    ends[2 * k + 1] = end(links[k].target);
  }
  return ends;
}
