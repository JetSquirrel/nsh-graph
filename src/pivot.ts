/**
 * Pivot MDS (Brandes and Pich, "Eigensolver methods for progressive multidimensional scaling of large data",
 * 2006): a starting layout from graph distances. A few pivot nodes are picked far apart; every node's
 * breadth-first distance to each pivot gives it coordinates by classical multidimensional scaling. Nodes that are
 * close in the graph start close on screen, so a grid starts flat and the branches of a tree start apart, and the
 * force layout only has to polish. Costs about `pivots` breadth-first searches plus n × pivots² multiplications.
 *
 * Plain TypeScript. `pivotLayout` is a generator that yields between chunks of work, so a large graph can be
 * placed a slice at a time; the work itself is in plain functions over ranges, with `var` locals, which QuickJS
 * runs several times faster than the same loops inside a generator.
 */

/** Rows of a chunk between yields. */
const ROWS = 2048;

/**
 * Places `n` nodes linked by `edges` (pairs of indices, `ends[2i]` and `ends[2i + 1]`), and writes x, y into
 * `out` (2 per node). `random` gives numbers in [0, 1). The result is centered on (0, 0) and scaled so the mean
 * edge is `linkDistance` long.
 */
export function* pivotLayout(
  n: number,
  ends: ArrayLike<number>,
  linkDistance: number,
  random: () => number,
  out: Float64Array,
): Generator<void, void, void> {
  if (n === 0) return;
  const { start, adj } = adjacency(n, ends);
  yield;

  // Pivots, picked max-min: each next one is the node farthest from those picked so far. The first is the
  // busiest node. Fewer pivots on big graphs: the products below grow with their square.
  const k = Math.min(n, n > 10_000 ? 16 : n > 1000 ? 24 : 32);
  // c[i * k + p]: from pivot p to node i, then squared and centered in place (one n × k matrix, not two).
  const c = new Float64Array(n * k);
  const nearest = new Float64Array(n).fill(Infinity);
  const queue = new Int32Array(n);
  let pivot = 0;
  for (let i = 1; i < n; i++) if (start[i + 1] - start[i] > start[pivot + 1] - start[pivot]) pivot = i;
  for (let p = 0; p < k; p++) {
    pivot = bfs(n, start, adj, pivot, c, p, k, queue, nearest);
    yield;
  }

  // Squared distances, double centered: c[i][p] = -1/2 (d² - row mean - column mean + grand mean).
  const colMean = new Float64Array(k);
  const rowMean = new Float64Array(n);
  // A column at a time, adding up in the same order as one pass would.
  let total = 0;
  for (let p = 0; p < k; p++) {
    total += squareColumn(p, n, k, c, rowMean, colMean);
    yield;
  }
  for (let i = 0; i < n; i++) rowMean[i] /= k;
  const grand = total / (n * k);
  yield;
  for (let i = 0; i < n; i += ROWS) {
    center(Math.min(n, i + ROWS), i, k, c, rowMean, colMean, grand);
    yield;
  }

  // B = Cᵀ C (k × k), and its top two eigenvectors by power iteration.
  const b = new Float64Array(k * k);
  for (let i = 0; i < n; i += ROWS) {
    gram(i, Math.min(n, i + ROWS), k, c, b);
    yield;
  }
  for (let p = 0; p < k; p++) for (let q = 0; q < p; q++) b[p * k + q] = b[q * k + p];
  const v1 = eigenvector(k, b, random, null);
  const v2 = eigenvector(k, b, random, v1);
  yield;

  // Coordinates: C v for each axis.
  for (let i = 0; i < n; i += ROWS) {
    project(i, Math.min(n, i + ROWS), k, c, v1, v2, out);
    yield;
  }
  yield* finishSteps(n, ends, linkDistance, random, out);
}

/** The links as compressed rows: node v's neighbors are adj[start[v] .. start[v + 1]). Loops are left out. */
function adjacency(n: number, ends: ArrayLike<number>) {
  var m = ends.length >> 1;
  var start = new Int32Array(n + 1);
  var i, a, b;
  for (i = 0; i < m; i++) {
    a = ends[2 * i];
    b = ends[2 * i + 1];
    if (a === b) continue;
    start[a + 1]++;
    start[b + 1]++;
  }
  for (i = 0; i < n; i++) start[i + 1] += start[i];
  var adj = new Int32Array(start[n]);
  var fill = start.slice(0, n);
  for (i = 0; i < m; i++) {
    a = ends[2 * i];
    b = ends[2 * i + 1];
    if (a === b) continue;
    adj[fill[a]++] = b;
    adj[fill[b]++] = a;
  }
  return { start, adj };
}

/**
 * Breadth-first distances from `pivot` into column `col` of dist (node i's at `dist[i * k + col]`); nodes it cannot
 * reach (other components) get a little more than the farthest it can, so they start apart. Updates `nearest`
 * (each node's distance to the closest pivot so far) and returns the next pivot: the node farthest from all of them.
 */
function bfs(
  n: number, start: Int32Array, adj: Int32Array, pivot: number,
  dist: Float64Array, col: number, k: number, queue: Int32Array, nearest: Float64Array,
): number {
  var i, v, w, e, e1, d;
  for (i = 0; i < n; i++) dist[i * k + col] = -1;
  dist[pivot * k + col] = 0;
  var head = 0;
  var tail = 0;
  var far = 0;
  queue[tail++] = pivot;
  while (head < tail) {
    v = queue[head++];
    d = dist[v * k + col] + 1;
    e1 = start[v + 1];
    for (e = start[v]; e < e1; e++) {
      w = adj[e];
      if (dist[w * k + col] >= 0) continue;
      dist[w * k + col] = d;
      if (d > far) far = d;
      queue[tail++] = w;
    }
  }
  var next = pivot;
  var best = -1;
  for (i = 0; i < n; i++) {
    d = dist[i * k + col];
    if (d < 0) dist[i * k + col] = d = far + 1;
    if (d < nearest[i]) nearest[i] = d;
    if (nearest[i] > best) {
      best = nearest[i];
      next = i;
    }
  }
  return next;
}

/**
 * Squares column p of the distances in c (row per node) in place, adds it to the row sums, sets its column mean,
 * and returns its sum.
 */
function squareColumn(p: number, n: number, k: number, c: Float64Array, rowMean: Float64Array, colMean: Float64Array): number {
  var i, d;
  var sum = 0;
  for (i = 0; i < n; i++) {
    d = c[i * k + p];
    d *= d;
    c[i * k + p] = d;
    sum += d;
    rowMean[i] += d;
  }
  colMean[p] = sum / n;
  return sum;
}

function center(i1: number, i0: number, k: number, c: Float64Array, rowMean: Float64Array, colMean: Float64Array, grand: number) {
  var i, p, o, r;
  for (i = i0; i < i1; i++) {
    o = i * k;
    r = rowMean[i] - grand;
    for (p = 0; p < k; p++) c[o + p] = -0.5 * (c[o + p] - r - colMean[p]);
  }
}

/** Adds rows i0..i1 of Cᵀ C into the upper triangle of b. */
function gram(i0: number, i1: number, k: number, c: Float64Array, b: Float64Array) {
  var i, p, q, o, cp, bp;
  for (i = i0; i < i1; i++) {
    o = i * k;
    for (p = 0; p < k; p++) {
      cp = c[o + p];
      if (cp === 0) continue;
      bp = p * k;
      for (q = p; q < k; q++) b[bp + q] += cp * c[o + q];
    }
  }
}

/** The top eigenvector of the symmetric k × k matrix b, kept apart from `other` when given, by power iteration. */
function eigenvector(k: number, b: Float64Array, random: () => number, other: Float64Array | null): Float64Array {
  let v = new Float64Array(k);
  for (let p = 0; p < k; p++) v[p] = random() - 0.5;
  for (let iter = 0; iter < 200; iter++) {
    const w = new Float64Array(k);
    for (let p = 0; p < k; p++) {
      let s = 0;
      for (let q = 0; q < k; q++) s += b[p * k + q] * v[q];
      w[p] = s;
    }
    if (other) {
      let dot = 0;
      for (let p = 0; p < k; p++) dot += w[p] * other[p];
      for (let p = 0; p < k; p++) w[p] -= dot * other[p];
    }
    let norm = 0;
    for (let p = 0; p < k; p++) norm += w[p] * w[p];
    norm = Math.sqrt(norm);
    if (norm < 1e-12) return v;
    let change = 0;
    for (let p = 0; p < k; p++) {
      w[p] /= norm;
      change += Math.abs(w[p] - v[p]);
    }
    v = w;
    if (change < 1e-9) break;
  }
  return v;
}

function project(i0: number, i1: number, k: number, c: Float64Array, v1: Float64Array, v2: Float64Array, out: Float64Array) {
  var i, p, o, x, y, cp;
  for (i = i0; i < i1; i++) {
    o = i * k;
    x = 0;
    y = 0;
    for (p = 0; p < k; p++) {
      cp = c[o + p];
      x += cp * v1[p];
      y += cp * v2[p];
    }
    out[2 * i] = x;
    out[2 * i + 1] = y;
  }
}

/**
 * Centers the layout, scales it so the mean edge is `linkDistance` long, and adds a little jitter, so nodes the
 * pivots cannot tell apart (the leaves of a star) do not start on top of each other. In slices of `ROWS` nodes or
 * edges, which add up in the same order as one pass would.
 */
function* finishSteps(
  n: number, ends: ArrayLike<number>, linkDistance: number, random: () => number, out: Float64Array,
): Generator<void, void, void> {
  const sums = new Float64Array(3); // x, y; then the edges' total length
  for (let i = 0; i < n; i += ROWS) {
    sumPositions(i, Math.min(n, i + ROWS), out, sums);
    yield;
  }
  const cx = sums[0] / n;
  const cy = sums[1] / n;
  const m = ends.length >> 1;
  let counted = 0;
  for (let i = 0; i < m; i += ROWS) {
    counted += sumEdges(i, Math.min(m, i + ROWS), ends, out, sums);
    yield;
  }
  const mean = counted > 0 ? sums[2] / counted : 0;
  const scale = mean > 1e-9 ? linkDistance / mean : 1;
  for (let i = 0; i < n; i += ROWS) {
    jitter(i, Math.min(n, i + ROWS), cx, cy, scale, linkDistance, random, out);
    yield;
  }
}

function sumPositions(i0: number, i1: number, out: Float64Array, sums: Float64Array) {
  var i;
  var cx = sums[0];
  var cy = sums[1];
  for (i = i0; i < i1; i++) {
    cx += out[2 * i];
    cy += out[2 * i + 1];
  }
  sums[0] = cx;
  sums[1] = cy;
}

/** Adds the lengths of edges i0..i1 (loops left out) to sums[2], and returns how many it added. */
function sumEdges(i0: number, i1: number, ends: ArrayLike<number>, out: Float64Array, sums: Float64Array): number {
  var i, a, b;
  var total = sums[2];
  var counted = 0;
  for (i = i0; i < i1; i++) {
    a = ends[2 * i];
    b = ends[2 * i + 1];
    if (a === b) continue;
    total += Math.hypot(out[2 * a] - out[2 * b], out[2 * a + 1] - out[2 * b + 1]);
    counted++;
  }
  sums[2] = total;
  return counted;
}

function jitter(
  i0: number, i1: number, cx: number, cy: number, scale: number, linkDistance: number, random: () => number,
  out: Float64Array,
) {
  var i, angle, r;
  for (i = i0; i < i1; i++) {
    angle = random() * Math.PI * 2;
    r = linkDistance * 0.15 * random();
    out[2 * i] = (out[2 * i] - cx) * scale + Math.cos(angle) * r;
    out[2 * i + 1] = (out[2 * i + 1] - cy) * scale + Math.sin(angle) * r;
  }
}
