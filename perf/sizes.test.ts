/**
 * The largest graph nsh-graph draws without freezing, measured as anvaka's "graph drawing libraries" page
 * measures 22 JS libraries (https://anvaka.github.io/graph-drawing-libraries/): square grids from 20 × 20 to
 * 400 × 400, sides growing ~1.22× a step, size counted as nodes + links (1,160 to 479,200).
 *
 * In a browser a page freezes when the tab stops answering for 10 s. NSH is stricter: it stops any single call
 * into JS that runs past 2 s. So a size is "ok" here when every call the view makes stays under that: loading
 * the data (as GraphView loads large graphs, a slice at a time with `setDataAsync`: "load" is the longest the
 * app went without a turn of the event loop), one layout step, and one frame drawn at fit zoom into a
 * 1280 × 800 canvas.
 *
 *   nsh test perf/sizes.test.ts
 */
import { OffscreenCanvas, Path2D } from "nsh";
import { expect, test } from "nsh/test";
import * as native from "nsh-graph/native";
import { GraphEngine } from "../src/engine";
import { setNativeBackend, type NativeBackend } from "../src/native";
import { OTHER, PALETTE_LIGHT } from "../src/palette";
import { renderGraph, type Ctx2D, type RenderTheme } from "../src/render";
import type { GraphData } from "../src/types";

const W = 1280;
const H = 800;
/** NSH's own limit on one call into JS; a little under it, so the run is not cut off. */
const LIMIT_MS = 1800;
const SIDES = Array.from({ length: 16 }, (_, i) => Math.round(20 * Math.pow(400 / 20, i / 15)));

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

const THEME: RenderTheme = {
  background: "#ffffff", text: "#111111", surface: "#ffffff", edge: "#99999988", edgeHighlight: "#111111",
  edgeText: "#666666", selection: "#2563eb", palette: PALETTE_LIGHT, other: OTHER, fontFamily: "system-ui",
};
const PATHS = { path: (d: string) => new Path2D(d) };
const turn = () => new Promise((r) => setTimeout(r, 0));

function ms(f: () => void) {
  const t0 = Date.now();
  f();
  return Date.now() - t0;
}

type Row = { rust: boolean; side: number; size: number; load: number; loadTotal: number; tick: number; draw: number };

/** The slowest single call at this size; stops early (returns what it has) once one is past the limit. */
async function measure(side: number, rust: boolean): Promise<Row> {
  const data = grid(side);
  const row: Row = { rust, side, size: data.nodes.length + data.edges.length, load: 0, loadTotal: 0, tick: 0, draw: 0 };
  await turn();
  setNativeBackend(rust ? (native as unknown as NativeBackend) : null);
  const engine = new GraphEngine({ layout: "force", reduceMotion: true });
  setNativeBackend(null);
  engine.setSize(W, H);
  // The longest gap between turns of the event loop while it loads.
  let last = Date.now();
  const t0 = last;
  const watch = setInterval(() => {
    const t = Date.now();
    row.load = Math.max(row.load, t - last);
    last = t;
  }, 0);
  await engine.setDataAsync(data);
  clearInterval(watch);
  row.load = Math.max(row.load, Date.now() - last);
  row.loadTotal = Date.now() - t0;
  if (row.load > LIMIT_MS) return row;
  await turn();
  // The first steps are the hottest; take the worst of five.
  for (let i = 0; i < 5; i++) {
    row.tick = Math.max(row.tick, ms(() => engine.sim.tick()));
    if (row.tick > LIMIT_MS) return row;
    await turn();
  }
  const cx = new OffscreenCanvas(W, H).getContext("2d") as unknown as Ctx2D;
  engine.fit(false);
  for (let i = 0; i < 3; i++) {
    row.draw = Math.max(row.draw, ms(() => renderGraph(cx, engine, THEME, W, H, rust ? PATHS : undefined)));
    if (row.draw > LIMIT_MS) return row;
    await turn();
  }
  return row;
}

const worst = (r: Row) => Math.max(r.load, r.tick, r.draw);
const fmt = (r: Row) =>
  `${r.rust ? "Rust" : "TS  "} ${`${r.side}×${r.side}`.padStart(7)} ${String(r.size).padStart(7)}   load ${String(r.load).padStart(4)} (total ${String(r.loadTotal).padStart(5)})   tick ${String(r.tick).padStart(5)}   draw ${String(r.draw).padStart(5)} ms`;

// One test per size, smallest first, so each row is printed as soon as it is measured: when a call runs past
// the limit NSH stops the script, and that size's test fails with "a call into JS exceeded its budget".
// The sizes after one that was stopped are skipped.
const stop = { ts: false, rust: false };
for (const rust of [false, true]) {
  for (const side of SIDES) {
    test(`${rust ? "Rust backend" : "TypeScript"}, ${side}×${side}`, async () => {
      const key = rust ? "rust" : "ts";
      if (stop[key]) return;
      stop[key] = true; // stays set if NSH stops the script mid-measure
      const r = await measure(side, rust);
      console.log(fmt(r));
      stop[key] = worst(r) > LIMIT_MS;
      expect(worst(r)).toBeLessThan(LIMIT_MS);
    }, 120_000);
  }
}
