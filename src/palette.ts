/**
 * Categorical colors.
 *
 * Eight hues in a fixed order, stepped separately for light and dark surfaces. The order was validated
 * for color-vision-deficiency separation between neighbors, so it is not cycled: a ninth category shares
 * the neutral `OTHER` color instead of getting a generated hue. A category keeps its slot for the life of
 * the assigner, so filtering the graph never repaints the categories that remain.
 */

export const PALETTE_LIGHT = [
  "#2a78d6", // blue
  "#eb6834", // orange
  "#1baf7a", // aqua
  "#eda100", // yellow
  "#e87ba4", // magenta
  "#008300", // green
  "#6250d6", // violet
  "#e34948", // red
] as const;

export const PALETTE_DARK = [
  "#3987e5",
  "#d95926",
  "#199e70",
  "#c98500",
  "#d55181",
  "#0ca30c",
  "#9085e9",
  "#e66767",
] as const;

/** Categories past the end of the palette. */
export const OTHER = "#898781";

/**
 * Hands out palette slots. A key keeps its slot while it is shown, so filtering never repaints the keys
 * that remain; a slot is only reused once its key is gone and a new key needs it. When keys arrive, the
 * biggest get slots first, so what folds into the neutral color are the smallest.
 */
export class SlotAssigner {
  /** key -> slot; -1 for a key past the palette's end. */
  private slots = new Map<string, number>();
  private present: string[] = [];
  /** Bumped whenever slots may have changed, so colors worked out from them can be kept until then. */
  version = 0;

  constructor(private capacity: number) {}

  /** Declares the keys now shown, biggest first, and gives slots to those without one. */
  prepare(keysBySize: string[]) {
    const prevShown = new Set(this.present);
    this.present = keysBySize;
    const shown = new Set(keysBySize);
    // Evict absent overflow (-1) keys so the map stays bounded.
    for (const [k, s] of this.slots) {
      if (s < 0 && !shown.has(k)) this.slots.delete(k);
    }
    const taken = new Set<number>();
    for (const k of keysBySize) {
      const s = this.slots.get(k);
      if (s !== undefined && s >= 0) taken.add(s);
    }
    let changed = false;
    for (const k of keysBySize) {
      const s = this.slots.get(k);
      // Keep existing palette slots, and keep already-shown overflow (-1) keys in OTHER so filtering never repaints them.
      if (s !== undefined && (s >= 0 || prevShown.has(k))) continue;
      let free = -1;
      for (let i = 0; i < this.capacity; i++) {
        if (!taken.has(i)) {
          free = i;
          break;
        }
      }
      if (free >= 0) {
        // Whoever held it is gone: forget them.
        for (const [other, slot] of this.slots) if (slot === free && !shown.has(other)) this.slots.delete(other);
        taken.add(free);
      }
      if (s !== free) {
        this.slots.set(k, free);
        changed = true;
      }
    }
    if (changed) this.version++;
  }

  /** The slot of `key`, or -1 when the palette is used up. A key never prepared gets the next free slot. */
  slot(key: string): number {
    const s = this.slots.get(key);
    if (s !== undefined) return s;
    this.prepare([...this.present, key]);
    return this.slots.get(key)!;
  }

  setCapacity(capacity: number) {
    if (capacity !== this.capacity) {
      const keys = this.present;
      this.capacity = capacity;
      this.slots.clear();
      this.present = [];
      this.version++;
      this.prepare(keys);
    }
  }

  /** Forgets every slot (call `prepare` next). */
  reset() {
    this.version++;
    this.slots.clear();
    this.present = [];
  }
}

/** Compares strings with their numbers by value: "Group 8" before "Group 10". */
export function naturalCompare(a: string, b: string): number {
  const re = /(\d+)|(\D+)/g;
  const pa = a.match(re) ?? [];
  const pb = b.match(re) ?? [];
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    const nx = /^\d/.test(x);
    const ny = /^\d/.test(y);
    if (nx && ny) return Number(x) - Number(y) || x.length - y.length;
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length;
}

/** Parses `#rgb`, `#rgba`, `#rrggbb` and `#rrggbbaa`; null for anything else. */
export function parseHex(color: string): [number, number, number, number] | null {
  const m = /^#([0-9a-f]{3,8})$/i.exec(color.trim());
  if (!m) return null;
  let h = m[1];
  if (h.length === 3 || h.length === 4) h = h.split("").map((c) => c + c).join("");
  if (h.length !== 6 && h.length !== 8) return null;
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), h.length === 8 ? n(6) / 255 : 1];
}

function splitCssArgs(body: string): [string[], string | null] | null {
  const trimmed = body.trim();
  if (!trimmed) return null;
  if (trimmed.includes(",")) {
    if (trimmed.includes("/")) return null;
    const parts = trimmed.split(",").map((p) => p.trim());
    if (parts.some((p) => p === "") || (parts.length !== 3 && parts.length !== 4)) return null;
    return [parts.slice(0, 3), parts.length === 4 ? parts[3] : null];
  }
  const slash = trimmed.split("/");
  if (slash.length > 2) return null;
  const chans = slash[0].trim().split(/\s+/);
  if (chans.length !== 3 || chans.some((p) => p === "")) return null;
  if (slash.length === 2) {
    const a = slash[1].trim();
    if (!a || /\s/.test(a)) return null;
    return [chans, a];
  }
  return [chans, null];
}

function parseNumberOrPercent(token: string, max: number): number | null {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(%?)$/.exec(token);
  if (!m) return null;
  const v = parseFloat(m[1]);
  if (!Number.isFinite(v)) return null;
  const scaled = m[2] === "%" ? (v / 100) * max : v;
  return Math.max(0, Math.min(max, scaled));
}

function parseHue(token: string): number | null {
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)?$/i.exec(token);
  if (!m) return null;
  const v = parseFloat(m[1]);
  if (!Number.isFinite(v)) return null;
  const unit = (m[2] ?? "deg").toLowerCase();
  const deg =
    unit === "deg" ? v
    : unit === "rad" ? (v * 180) / Math.PI
    : unit === "grad" ? v * 0.9
    : v * 360;
  return ((deg % 360) + 360) % 360;
}

/** Parses `#hex`, `rgb()`, `rgba()`, `hsl()`, and `hsla()` (CSS Color 3 & 4); null for anything else. */
export function parseColor(color: string): [number, number, number, number] | null {
  const s = color.trim();
  if (s.startsWith("#")) return parseHex(s);
  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/i.exec(s);
  if (rgbMatch) {
    const parsed = splitCssArgs(rgbMatch[1]);
    if (!parsed) return null;
    const [chans, alphaStr] = parsed;
    const r = parseNumberOrPercent(chans[0], 255);
    const g = parseNumberOrPercent(chans[1], 255);
    const b = parseNumberOrPercent(chans[2], 255);
    const a = alphaStr === null ? 1 : parseNumberOrPercent(alphaStr, 1);
    if (r === null || g === null || b === null || a === null) return null;
    return [Math.round(r), Math.round(g), Math.round(b), a];
  }
  const hslMatch = /^hsla?\(\s*([^)]+)\s*\)$/i.exec(s);
  if (hslMatch) {
    const parsed = splitCssArgs(hslMatch[1]);
    if (!parsed) return null;
    const [chans, alphaStr] = parsed;
    const h = parseHue(chans[0]);
    const sat = parseNumberOrPercent(chans[1], 100);
    const light = parseNumberOrPercent(chans[2], 100);
    const a = alphaStr === null ? 1 : parseNumberOrPercent(alphaStr, 1);
    if (h === null || sat === null || light === null || a === null) return null;
    const sv = sat / 100;
    const lv = light / 100;
    const c = (1 - Math.abs(2 * lv - 1)) * sv;
    const hp = h / 60;
    const x = c * (1 - Math.abs((hp % 2) - 1));
    let r1 = 0, g1 = 0, b1 = 0;
    if (hp < 1) { r1 = c; g1 = x; }
    else if (hp < 2) { r1 = x; g1 = c; }
    else if (hp < 3) { g1 = c; b1 = x; }
    else if (hp < 4) { g1 = x; b1 = c; }
    else if (hp < 5) { r1 = x; b1 = c; }
    else { r1 = c; b1 = x; }
    const m = lv - c / 2;
    return [Math.round((r1 + m) * 255), Math.round((g1 + m) * 255), Math.round((b1 + m) * 255), a];
  }
  return null;
}

function channel(c: number) {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** WCAG relative luminance of a CSS color (`#hex`, `rgb`/`rgba`, `hsl`/`hsla`); 0.5 when it cannot be parsed. */
export function luminance(color: string): number {
  const rgb = parseColor(color);
  if (!rgb) return 0.5;
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

/**
 * The ink for text inside a `fill`: white, unless near-black reads much better (yellows, pale fills).
 * White is preferred because a caption on a saturated mark reads as part of the mark; the threshold keeps
 * white on every palette hue but yellow, as the palette's design asks.
 */
export function inkOn(fill: string): string {
  const l = luminance(fill);
  // Contrast against white vs. against #0b0b0b (luminance ~0.0033).
  const onWhite = 1.05 / (l + 0.05);
  const onBlack = (l + 0.05) / 0.0533;
  return onWhite >= onBlack * 0.35 ? "#ffffff" : "#0b0b0b";
}

/** `color` at `alpha` (0..1), for `#hex`, `rgb`/`rgba`, and `hsl`/`hsla`; other colors are returned unchanged. */
export function withAlpha(color: string, alpha: number): string {
  const rgb = parseColor(color);
  if (!rgb) return color;
  const a = Math.max(0, Math.min(1, rgb[3] * alpha));
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${a.toFixed(3)})`;
}
