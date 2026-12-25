/**
 * Display frames while the graph is dragged on a real host, as an app embedding the view gets them:
 *
 *   caffeinate -du nsh test perf/drag-host.test.ts --target macos --headless --fps -v
 *
 * (`caffeinate` keeps the display awake: asleep, everything is slow.) Each drag comes after a pause, as a user's does:
 * the macOS host paints a canvas that rested for 2 s on the CPU, on its main thread, until it has painted ten times
 * in a second, so the first frames of a drag are the slow ones, and drags in a row do not show it. With `--fps`,
 * `drain` is the main thread's time. Without --target there is no display to miss: it only checks that the drags work.
 */
import { open, test, type App } from "nsh/test";

async function probe(app: App, name: string, pause = 3200) {
  await app.wait(pause);
  await app.press("id:start");
  await app.drag("id:graph", { x: 240, y: 120 });
  await app.drag("id:graph", { x: -240, y: -120 });
  await app.press("id:stop");
  console.log(`HOST ${name} · ${app.texts().find((t) => t.startsWith("report:"))}`);
}

for (const n of [300, 1500, 5000]) {
  test(`drag frames, ${n} nodes`, async () => {
    const app = await open("./Drag.tsx", { width: 1280, height: 800 });
    await app.waitFor("id:graph");
    if (n !== 300) await app.press(`id:n${n}`);
    await probe(app, `${n} · pan while settling`, 0);
    await app.waitFor(`text:settled ${n} captions`, { timeout: 30_000 });
    await app.press("id:fit");
    await probe(app, `${n} · pan after a pause, whole graph`);
    await app.press("id:hub");
    await probe(app, `${n} · drag after a pause, zoomed in`);
  }, 120_000);
}
