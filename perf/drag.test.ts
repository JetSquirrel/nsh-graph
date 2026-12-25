/**
 * What a frame costs while the user drags, with the Rust backend: panning the background and dragging a node,
 * on a settled graph and on one still settling, with and without edge captions. Frames are paced at 60 Hz as a
 * host does, so the layout's budget sees real intervals. Prints one DRAG line per case:
 *
 *   nsh test perf/drag.test.ts -v
 */
import { OffscreenCanvas, Path2D } from "nsh";
import { test } from "nsh/test";
import * as native from "nsh-graph/native";
import { GraphEngine } from "../src/engine";
import type { NativeBackend } from "../src/native";
import { OTHER, PALETTE_LIGHT } from "../src/palette";
import { renderGraph, type Ctx2D, type RenderTheme } from "../src/render";
import { scaleFree } from "./graphs";

const THEME: RenderTheme = { background: "#ffffff", text: "#111111", surface: "#ffffff", edge: "#99999988", edgeHighlight: "#111111", edgeText: "#666666", selection: "#2563eb", palette: PALETTE_LIGHT, other: OTHER, fontFamily: "system-ui", edgeTint: true };
const PATHS = { path: (d: string) => new Path2D(d) };
const W = 1280;
const H = 800;
const FRAMES = 40;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))].toFixed(1);

for (const n of [300, 1500, 5000]) {
  for (const edgeLabels of [false, true]) {
    test(`drag, ${n} nodes, ${edgeLabels ? "edge captions" : "no edge captions"}`, async () => {
      const data = scaleFree(n, 2);
      for (const e of data.edges) e.caption = "RELATES_TO";
      const e = new GraphEngine({ layout: "force", edgeLabels }, native as unknown as NativeBackend);
      e.setSize(W, H);
      await e.setDataAsync(data);
      const cx = new OffscreenCanvas(W, H).getContext("2d") as unknown as Ctx2D;

      const run = async (name: string, move: (i: number) => void) => {
        const steps: number[] = [];
        const draws: number[] = [];
        const totals: number[] = [];
        let next = performance.now();
        for (let i = 0; i < FRAMES; i++) {
          await sleep(Math.max(0, next - performance.now()));
          const t0 = performance.now();
          move(i);
          e.step(t0);
          const t1 = performance.now();
          if (e.consumeDirty()) renderGraph(cx, e, THEME, W, H, PATHS);
          const t2 = performance.now();
          e.lastDrawMs = t2 - t1;
          steps.push(t1 - t0);
          draws.push(t2 - t1);
          totals.push(t2 - t0);
          next = Math.max(next + 16.7, t2);
        }
        console.log(
          `DRAG ${n} ${edgeLabels ? "captions" : "plain"} · ${name} · k ${e.k.toFixed(2)} · step p50 ${pct(steps, 0.5)} · ` +
            `draw p50 ${pct(draws, 0.5)} · frame p50 ${pct(totals, 0.5)} p95 ${pct(totals, 0.95)} ms`,
        );
      };
      const pan = (i: number) => {
        e.holdLayout();
        e.panBy(i % 20 < 10 ? 6 : -6, 3 * (i % 20 < 10 ? 1 : -1));
      };

      e.fit(false);
      await run("pan, settling", pan);
      const until = performance.now() + 4000;
      while (e.sim.running && performance.now() < until) {
        const end = performance.now() + 50;
        while (e.sim.running && performance.now() < end) e.sim.tick();
        await sleep(0);
      }
      e.sim.sync();
      e.geometryVersion++;
      e.fit(false);
      await run("pan, settled", pan);
      e.zoomAt(0.8 / e.k, W / 2, H / 2);
      await run("pan, settled, zoomed in", pan);
      e.fit(false);
      const hit = e.nodes.findIndex((m) => m.degree >= 3);
      const from = e.graphToScreen(e.nodes[hit].x, e.nodes[hit].y);
      e.dragStart(hit);
      await run("drag a node", (i) => e.dragMove(from.x + 3 * (i % 20), from.y + 2 * (i % 20)));
      e.dragEnd();
      // What hovering costs per pointer (or wheel) event: over the background, the worst case.
      let hover = 0;
      for (let i = 0; i < 20; i++) {
        const t0 = performance.now();
        e.hoverAt(5 + i, 5);
        hover += performance.now() - t0;
      }
      console.log(`DRAG ${n} ${edgeLabels ? "captions" : "plain"} · one hover ${(hover / 20).toFixed(2)} ms`);
      e.dispose();
    }, 60_000);
  }
}
