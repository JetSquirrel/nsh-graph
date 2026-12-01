import { OffscreenCanvas, Path2D } from "nsh";
import { expect, test } from "nsh/test";
import * as native from "nsh-graph/native";
import { GraphEngine } from "../src/engine";
import { setNativeBackend, type NativeBackend } from "../src/native";
import { OTHER, PALETTE_LIGHT } from "../src/palette";
import { renderGraph, type Ctx2D, type RenderTheme } from "../src/render";
import { scaleFree } from "./graphs";
const THEME: RenderTheme = { background: "#ffffff", text: "#111111", surface: "#ffffff", edge: "#99999988", edgeHighlight: "#111111", edgeText: "#666666", selection: "#2563eb", palette: PALETTE_LIGHT, other: OTHER, fontFamily: "system-ui" };
const PATHS = { path: (d: string) => new Path2D(d) };
const turn = () => new Promise((r) => setTimeout(r, 0));
test("tint cost, 5000 nodes", async () => {
  const data = scaleFree(5000, 2);
  for (const rust of [false, true]) {
    setNativeBackend(rust ? (native as unknown as NativeBackend) : null);
    const e = new GraphEngine({ layout: "grid", reduceMotion: true });
    setNativeBackend(null);
    e.setSize(1000, 700); e.setData(data); e.fit(false);
    const cx = new OffscreenCanvas(1000, 700).getContext("2d") as unknown as Ctx2D;
    const best = { plain: Infinity, tint: Infinity };
    for (let i = 0; i < 6; i++) for (const [k, t] of [["plain", THEME], ["tint", { ...THEME, edgeTint: true }]] as const) {
      await turn();
      const t0 = Date.now();
      renderGraph(cx, e, t, 1000, 700, rust ? PATHS : undefined);
      best[k] = Math.min(best[k], Date.now() - t0);
    }
    console.log(`TINT ${rust ? "rust" : "ts  "}: plain ${best.plain} ms, tinted ${best.tint} ms`);
    expect(best.tint).toBeLessThan(best.plain * 2 + 10);
  }
}, 120_000);

test("tinted edges: one batched trace draws what a trace per color drew", () => {
  const data = scaleFree(800, 2);
  setNativeBackend(native as unknown as NativeBackend);
  const e = new GraphEngine({ layout: "grid", reduceMotion: true });
  setNativeBackend(null);
  e.setSize(1000, 700);
  e.setData(data);
  e.fit(false);
  e.setSelected({ kind: "node", id: "v3" }); // so all three passes have edges: dimmed, normal, highlighted
  /** What each color strokes and fills, as path data: the paths are kept as their SVG strings. */
  const record = () => {
    const out = new Map<string, string[]>();
    const state: Record<string, unknown> = {};
    const put = (style: unknown, d: unknown) => {
      if (typeof d !== "string" || d === "") return;
      const k = String(style);
      if (!out.has(k)) out.set(k, []);
      out.get(k)!.push(d);
    };
    const ctx = new Proxy({} as Ctx2D, {
      get(_, key: string) {
        if (key === "measureText") return (t: string) => ({ width: t.length * 6 });
        if (key === "stroke") return (p?: unknown) => put(state.strokeStyle, p);
        if (key === "fill") return (p?: unknown) => put(state.fillStyle, p);
        if (key in state) return state[key];
        return () => {};
      },
      set(_, key: string, value) {
        state[key] = value;
        return true;
      },
    });
    return { ctx, out };
  };
  const theme = { ...THEME, edgeTint: true };
  const asText = { path: (d: string) => d };
  const batched = record();
  renderGraph(batched.ctx, e, theme, 1000, 700, asText);
  // The same painter without traceEdgeBatches: the renderer falls back to one traceEdges per color.
  const painter = e.painter!;
  const saved = painter.traceEdgeBatches;
  (painter as { traceEdgeBatches?: unknown }).traceEdgeBatches = undefined;
  const perColor = record();
  e.geometryVersion++;
  renderGraph(perColor.ctx, e, theme, 1000, 700, asText);
  (painter as { traceEdgeBatches?: unknown }).traceEdgeBatches = saved;
  expect(batched.out.size).toBeGreaterThan(3);
  expect([...batched.out.keys()].sort()).toEqual([...perColor.out.keys()].sort());
  for (const [color, paths] of batched.out) expect(paths.join("|")).toBe(perColor.out.get(color)!.join("|"));
});

test("engine.dispose frees native ForceLayout and GraphPainter and remains safe for TS fallback", () => {
  setNativeBackend(native as unknown as NativeBackend);
  const e = new GraphEngine({ layout: "force", reduceMotion: false });
  setNativeBackend(null);
  e.setSize(800, 600);
  e.setData(scaleFree(50, 2));
  expect(e.painter).not.toBeNull();
  e.sim.tick(2);
  e.dispose();
  expect(e.painter).toBeNull();
  // Calling dispose() again is a safe no-op, and TS simulation fallback still ticks cleanly without throwing.
  e.dispose();
  e.sim.reheat(0.5);
  e.sim.tick(2);
  for (const n of e.nodes) {
    expect(Number.isFinite(n.x) && Number.isFinite(n.y)).toBe(true);
  }
});
