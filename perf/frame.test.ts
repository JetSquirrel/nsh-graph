/**
 * Where a frame goes on a 13,000-node tree (the size of VivaGraphJS's "Languages of the world"), with the Rust
 * backend: the engine's step, the drawing, the drawing without captions or without tinted edges, and a bare
 * simulation tick. Prints one FRAME line:
 *
 *   nsh test perf/frame.test.ts
 */
import { OffscreenCanvas, Path2D } from "nsh";
import { test } from "nsh/test";
import * as native from "nsh-graph/native";
import { GraphEngine } from "../src/engine";
import { setNativeBackend, type NativeBackend } from "../src/native";
import { OTHER, PALETTE_LIGHT } from "../src/palette";
import { renderGraph, type Ctx2D, type RenderTheme } from "../src/render";
import { preferential } from "../example/vivagraph";

const THEME: RenderTheme = { background: "#ffffff", text: "#111111", surface: "#ffffff", edge: "#99999988", edgeHighlight: "#111111", edgeText: "#666666", selection: "#2563eb", palette: PALETTE_LIGHT, other: OTHER, fontFamily: "system-ui", edgeTint: true };
const PATHS = { path: (d: string) => new Path2D(d) };
const turn = () => new Promise((r) => setTimeout(r, 0));

test("frame breakdown, 13k tree, Rust", async () => {
  setNativeBackend(native as unknown as NativeBackend);
  const e = new GraphEngine({ layout: "force" });
  setNativeBackend(null);
  e.setSize(1280, 800);
  await e.setDataAsync(preferential(13090, 1));
  const cx = new OffscreenCanvas(1280, 800).getContext("2d") as unknown as Ctx2D;

  /** Average ms of `run` over `n` frames, each in a turn of its own. */
  const average = async (n: number, run: (i: number) => void) => {
    let total = 0;
    for (let i = 0; i < n; i++) {
      await turn();
      const t0 = Date.now();
      run(i);
      total += Date.now() - t0;
    }
    return (total / n).toFixed(1);
  };
  let step = 0;
  let draw = 0;
  for (let i = 0; i < 30; i++) {
    await turn();
    let t0 = Date.now();
    e.step(i * 16);
    step += Date.now() - t0;
    t0 = Date.now();
    renderGraph(cx, e, THEME, 1280, 800, PATHS);
    draw += Date.now() - t0;
  }
  const redraw = (theme: RenderTheme) => () => {
    e.geometryVersion++;
    renderGraph(cx, e, theme, 1280, 800, PATHS);
  };
  e.setOptions({ labelMode: "never" });
  const noCaptions = await average(10, redraw(THEME));
  e.setOptions({ labelMode: "auto" });
  const noTint = await average(10, redraw({ ...THEME, edgeTint: false }));
  const tick = await average(20, () => e.sim.tick());
  console.log(
    `FRAME step ${(step / 30).toFixed(1)} ms · draw ${(draw / 30).toFixed(1)} ms · without captions ${noCaptions} · ` +
      `without tint ${noTint} · bare tick ${tick} ms`,
  );
}, 300_000);

/**
 * A whole settle of the same tree as the view runs it: a step and, when it changed something, a draw each frame.
 * Prints the layout's ticks, the frames, and the JS time they took (what the host adds to paint is not in it):
 *
 *   nsh test perf/frame.test.ts --filter settle
 */
for (const reduceMotion of [false, true]) {
  test(`settle, 13k tree, Rust, ${reduceMotion ? "reduced motion" : "animated"}`, async () => {
    setNativeBackend(native as unknown as NativeBackend);
    const e = new GraphEngine({ layout: "force", reduceMotion });
    setNativeBackend(null);
    let ticks = 0;
    const sim = e.sim as unknown as { tick: (...a: unknown[]) => unknown };
    const tick = sim.tick.bind(sim);
    sim.tick = (...a) => (ticks++, tick(...a));
    e.setSize(1280, 800);
    const t = performance.now();
    await e.setDataAsync(preferential(13090, 1));
    const load = performance.now() - t;
    const loadTicks = ticks;
    const cx = new OffscreenCanvas(1280, 800).getContext("2d") as unknown as Ctx2D;
    let frames = 0;
    let draws = 0;
    let busy = 0;
    let longest = 0;
    for (let more = true; more && frames < 5000; frames++) {
      await turn();
      const t0 = performance.now();
      more = e.step(t0);
      if (e.consumeDirty()) {
        const d0 = performance.now();
        renderGraph(cx, e, THEME, 1280, 800, PATHS);
        e.lastDrawMs = performance.now() - d0;
        draws++;
      }
      const ms = performance.now() - t0;
      busy += ms;
      longest = Math.max(longest, ms);
    }
    console.log(
      `SETTLE ${reduceMotion ? "reduced motion" : "animated"} · load ${load.toFixed(0)} ms (${loadTicks} ticks) · then ${ticks - loadTicks} ticks · ${frames} frames, ` +
        `${draws} drawn · JS ${(busy / 1000).toFixed(1)} s · longest frame ${longest.toFixed(0)} ms`,
    );
  }, 300_000);
}
