/**
 * The graphs of VivaGraphJS's examples (https://github.com/anvaka/VivaGraphJS/tree/master/examples), built in
 * code so nothing is downloaded or stored: hello, groups, big, dynamic, and a 2D lattice in place of its 3D cube.
 */
import type { GraphData, GraphNode } from "nsh-graph";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(1664525, s) + 1013904223) >>> 0) / 4294967296;
}

/** hello.html: four nodes, one call. */
export function hello(): GraphData {
  return {
    nodes: ["one", "two", "three", "four"].map((id) => ({ id, caption: id })),
    edges: [
      { from: "one", to: "two" },
      { from: "two", to: "three" },
      { from: "three", to: "four" },
      { from: "four", to: "one" },
    ],
  };
}

/**
 * groups.html: `teams` teams of `size` people. Each person knows a few teammates and, now and then,
 * someone on another team, so the teams hold together but still touch.
 */
export function teams(teamCount = 6, size = 240, seed = 7): GraphData {
  const rand = rng(seed);
  const names = ["Design", "Platform", "Mobile", "Data", "Growth", "Support", "Sales", "Legal"];
  const nodes: GraphNode[] = [];
  const edges: GraphData["edges"] = [];
  for (let t = 0; t < teamCount; t++) {
    const team = names[t % names.length];
    for (let i = 0; i < size; i++) {
      const id = `${t}-${i}`;
      nodes.push({ id, caption: `${team} ${i + 1}`, category: team, group: team });
      // Two links to earlier teammates (a connected team), one in twenty to another team.
      if (i > 0) edges.push({ from: id, to: `${t}-${Math.floor(rand() * i)}` });
      if (i > 2) edges.push({ from: id, to: `${t}-${Math.floor(rand() * i)}` });
      if (t > 0 && rand() < 0.05) edges.push({ from: id, to: `${Math.floor(rand() * t)}-${Math.floor(rand() * size)}` });
    }
  }
  return { nodes, edges };
}

/** big.html: preferential attachment, seeded, `n` nodes with `m` links each. */
export function preferential(n: number, m = 1, seed = 42): GraphData {
  const rand = rng(seed);
  const nodes = Array.from({ length: n }, (_, i) => ({ id: `p${i}`, caption: `p${i}` }));
  const ends: number[] = [0];
  const edges: GraphData["edges"] = [];
  for (let i = 1; i < n; i++) {
    for (let j = 0; j < Math.min(m, i); j++) {
      const t = ends[Math.floor(rand() * ends.length)];
      edges.push({ from: `p${i}`, to: `p${t}` });
      ends.push(t);
    }
    ends.push(i);
  }
  return { nodes, edges };
}

/** A `w` × `h` grid: VivaGraph's 3D cube, flattened (nsh-graph lays out in 2D). */
export function lattice(w: number, h = w): GraphData {
  const nodes: GraphNode[] = [];
  const edges: GraphData["edges"] = [];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const id = `${x},${y}`;
      nodes.push({ id, caption: id });
      if (x > 0) edges.push({ from: `${x - 1},${y}`, to: id });
      if (y > 0) edges.push({ from: `${x},${y - 1}`, to: id });
    }
  return { nodes, edges };
}

/** dynamic.html: the seed of a graph that grows. */
export function seedling(): GraphData {
  return { nodes: [{ id: "g0", caption: "tap me", category: "new" }], edges: [] };
}

/** dynamic.html: three new nodes linked to `from`. `count` is how many nodes the graph has so far. */
export function sprout(from: string, count: number): GraphData {
  const ids = [0, 1, 2].map((i) => `g${count + i}`);
  return {
    nodes: ids.map((id) => ({ id, caption: id, category: "new" })),
    edges: ids.map((id) => ({ from, to: id })),
  };
}
