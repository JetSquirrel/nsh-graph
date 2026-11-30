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
