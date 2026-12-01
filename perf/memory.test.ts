/**
 * Where the JS heap goes on a big graph. NSH caps the heap at 256 MB and has no API to read it, so each test
 * builds one stage, then allocates 1 MB blocks until NSH stops the script, printing a count as it goes: the last
 * count printed is the headroom left, and 256 minus it what the stage holds. Run one stage at a time, since
 * running out of memory ends the run:
 *
 *   nsh test perf/memory.test.ts --filter "memory: data"
 */
import { test } from "nsh/test";
import * as native from "nsh-graph/native";
import { emptyEdges } from "../src/edges";
import { GraphEngine } from "../src/engine";
import { setNativeBackend, type NativeBackend } from "../src/native";
import type { GraphData } from "../src/types";

const SIDE = 180; // 32,400 nodes + 64,440 links = 96,840

function grid(side: number): GraphData {
  const nodes = [];
  const edges = [];
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const id = `${x},${y}`;
      nodes.push({ id });
      if (x > 0) edges.push({ from: `${x - 1},${y}`, to: id });
      if (y > 0) edges.push({ from: `${x},${y - 1}`, to: id });
    }
  return { nodes, edges };
}

const keep: unknown[] = [];
async function headroom(label: string) {
  await new Promise((r) => setTimeout(r, 0));
  const blocks: Float64Array[] = [];
  for (let mb = 1; ; mb++) {
    blocks.push(new Float64Array(131072)); // 1 MB
    if (mb % 4 === 0) console.log(`HEADROOM ${label} ${mb} MB`);
    if (mb % 32 === 0) await new Promise((r) => setTimeout(r, 0));
  }
}

test("memory: nothing", async () => {
  await headroom("nothing");
}, 120_000);

test("memory: data", async () => {
  keep.push(grid(SIDE));
  await headroom("data");
}, 120_000);

for (const rust of [false, true]) {
  test(`memory: engine ${rust ? "rust" : "ts"}`, async () => {
    const data = grid(SIDE);
    keep.push(data);
    setNativeBackend(rust ? (native as unknown as NativeBackend) : null);
    const e = new GraphEngine({ layout: "force", reduceMotion: true });
    setNativeBackend(null);
    e.setSize(1280, 800);
    await e.setDataAsync(data);
    keep.push(e);
    await headroom(`engine-${rust ? "rust" : "ts"}`);
  }, 300_000);
}

test("memory: engine rust, nodes only", async () => {
  const data = grid(SIDE);
  const nodesOnly = { nodes: data.nodes, edges: [] };
  keep.push(nodesOnly);
  setNativeBackend(native as unknown as NativeBackend);
  const e = new GraphEngine({ layout: "force", reduceMotion: true });
  setNativeBackend(null);
  e.setSize(1280, 800);
  await e.setDataAsync(nodesOnly);
  keep.push(e);
  await headroom("engine-rust-nodes-only");
}, 300_000);

test("memory: data, nodes only", async () => {
  keep.push({ nodes: grid(SIDE).nodes, edges: [] });
  await headroom("data-nodes-only");
}, 120_000);

// Attribution: load the graph, drop one structure, and see how much headroom comes back.
const DROPS: Record<string, (e: Record<string, unknown>) => void> = {
  drawnEdges: (e) => { e.drawnEdges = emptyEdges(); },
  modelEdges: (e) => { e.modelEdges = []; },
  modelIncidence: (e) => { e.modelIncidence = { incStart: new Uint32Array(1), inc: new Uint32Array(0) }; },
  simEnds: (e) => { (e.sim as Record<string, unknown>).ends = new Uint32Array(0); },
  shapes: (e) => { e.shapes = []; e.shapeStamp = []; },
  adjacency: (e) => { e.adj = { nbrStart: new Uint32Array(1), nbr: new Uint32Array(0), incStart: new Uint32Array(1), inc: new Uint32Array(0) }; },
};
for (const name of Object.keys(DROPS)) {
  test(`memory: drop ${name}`, async () => {
    const data = grid(SIDE);
    keep.push(data);
    setNativeBackend(native as unknown as NativeBackend);
    const e = new GraphEngine({ layout: "force", reduceMotion: true });
    setNativeBackend(null);
    e.setSize(1280, 800);
    await e.setDataAsync(data);
    DROPS[name](e as unknown as Record<string, unknown>);
    keep.push(e);
    await headroom(`drop-${name}`);
  }, 300_000);
}

/**
 * Loads the graph and returns without keeping anything. In a function of its own: a block's `const`s in an async
 * function stay alive across its later `await`s, so dropping the engine at the end of a block keeps it.
 */
async function loadAndForget(rust: boolean, async: boolean) {
  const data = grid(SIDE);
  setNativeBackend(rust ? (native as unknown as NativeBackend) : null);
  const e = new GraphEngine({ layout: "force", reduceMotion: true });
  setNativeBackend(null);
  e.setSize(1280, 800);
  if (async) await e.setDataAsync(data);
  else e.setData(data);
}

for (const [name, rust, async] of [["", true, true], [" ts async", false, true], [" ts sync", false, false]] as const) {
  test(`memory: load${name}, then drop everything`, async () => {
    await loadAndForget(rust, async);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 10));
    await headroom(`dropped${name ? "-" + name.trim().replace(" ", "-") : "-all"}`);
  }, 300_000);
}

// The peak during a load, which is what has to fit: take `mb` first, then load (Rust backend). The largest `mb`
// that still loads is the headroom at the peak.
for (const mb of [128, 136, 144, 152, 160, 168, 172, 176, 180, 184]) {
  test(`memory: peak, load after ${mb} MB`, async () => {
    for (let i = 0; i < mb; i++) keep.push(new Float64Array(131072));
    const data = grid(SIDE);
    setNativeBackend(native as unknown as NativeBackend);
    const e = new GraphEngine({ layout: "force", reduceMotion: true });
    setNativeBackend(null);
    e.setSize(1280, 800);
    await e.setDataAsync(data);
    keep.push(e, data);
    console.log(`PEAK loaded after ${mb} MB`);
  }, 300_000);
}

test("memory: data built and dropped", async () => {
  { const d = grid(SIDE); keep.length = 0; void d; }
  await new Promise((r) => setTimeout(r, 10));
  await headroom("data-dropped");
}, 120_000);
