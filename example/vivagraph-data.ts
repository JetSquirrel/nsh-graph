/**
 * The real graphs of VivaGraphJS's examples (https://github.com/anvaka/VivaGraphJS/tree/master/examples/data),
 * fetched from GitHub when picked: nothing is stored in this repository, and each graph keeps the source and
 * license its file names (shown with it). Pinned to one commit, so the files never change under the gallery.
 */
import type { GraphData, GraphEdge, GraphNode } from "nsh-graph";

const COMMIT = "489dc24081b47a0c0e800b8d929f5f9d623ada24";
export const DATA_URL = `https://raw.githubusercontent.com/anvaka/VivaGraphJS/${COMMIT}/examples/data/`;

/** The graphs offered, smallest first. English nouns (74,000 nodes) is left out: it wants the Rust backend. */
export const vivaGraphs = [
  { id: "miserables", name: "Les Misérables", nodes: 77 },
  { id: "constellations", name: "Constellations", nodes: 88 },
  { id: "burgess-shale", name: "Burgess Shale food web", nodes: 142 },
  { id: "countries", name: "Countries and borders", nodes: 252 },
  { id: "london-underground", name: "London Underground", nodes: 269 },
  { id: "muscles-and-bones", name: "Muscles and bones", nodes: 443 },
  { id: "programming-languages", name: "Programming languages", nodes: 481 },
  { id: "nobel-advisors", name: "Nobel laureates and teachers", nodes: 846 },
  { id: "wordnet-mammals", name: "Mammals (WordNet)", nodes: 1165 },
  { id: "word-ladders", name: "Word ladders", nodes: 1300 },
  { id: "royal-houses", name: "Royal houses of Europe", nodes: 2793 },
  { id: "us-counties", name: "US counties", nodes: 3144 },
  { id: "air-routes", name: "Air routes", nodes: 3188 },
  { id: "greek-mythology", name: "Greek mythology", nodes: 3397 },
  { id: "chess-openings", name: "Chess openings", nodes: 3866 },
  { id: "influence", name: "Who influenced whom", nodes: 5978 },
  { id: "languages", name: "Languages of the world", nodes: 13090 },
  { id: "world-metros", name: "Metros of the world", nodes: 15758 },
] as const;

/**
 * A VivaGraphJS data file: `nodes` are rows of the values `fields` names, and `links` is a flat list of row
 * indexes, two per link. `colorBy` and `importance` name fields; `palette` maps `colorBy` values to colors;
 * `linkData` has a value per link, which `linkColors` maps to a color (`"self"`: the value is the color).
 */
export interface VivaGraphFile {
  title?: string;
  about?: string;
  source?: string;
  license?: string;
  fields: string[];
  nodes: unknown[][];
  links: number[];
  colorBy?: string;
  importance?: string;
  palette?: Record<string, string>;
  linkData?: unknown[];
  linkColors?: Record<string, string> | "self";
}

/** Past this many links, links are not given their own colors: each would be drawn on its own. */
const MAX_COLORED_LINKS = 2000;
const HEX = /^#[0-9a-f]{3,8}$/i;
/** White, which a light background would hide: such nodes get the shared gray instead. */
const WHITE = /^(#fff(f)?|#ffffff(ff)?|white)$/i;

/**
 * Turns a VivaGraphJS data file into graph data. A node's id is its `id` field (its row index without one), its
 * caption its `label`, its category its `colorBy` value (numbers fall into five ranges; colors become the node's
 * color, except white), its size grows with its `importance`, and its other fields are its `data` (those starting with `_` are
 * left out, as VivaGraphJS hides them).
 */
export function fromVivaGraph(file: VivaGraphFile): GraphData<Record<string, unknown>, unknown> {
  const fields = file.fields ?? [];
  const col = (name: string | undefined) => (name === undefined ? -1 : fields.indexOf(name));
  const idCol = col("id");
  const labelCol = col("label");
  const colorCol = col(file.colorBy);
  const importanceCol = col(file.importance);
  const rows = file.nodes ?? [];

  const ids = rows.map((row, i) => (idCol >= 0 && row[idCol] !== null && row[idCol] !== undefined ? String(row[idCol]) : String(i)));

  // What the colorBy values are: colors, numbers (ranged), or names.
  const values = colorCol >= 0 ? rows.map((row) => row[colorCol]) : [];
  const present = values.filter((v) => v !== null && v !== undefined && v !== "");
  // Colors: every value a #hex, or a field named for colors (its values may be CSS names too, as world-metros' are).
  const colorField = /colou?r/i.test(file.colorBy ?? "");
  const areColors =
    present.length > 0 && present.every((v) => typeof v === "string" && (colorField || HEX.test(v)));
  const areNumbers = !areColors && present.length > 0 && present.every((v) => typeof v === "number");
  const rangeOf = areNumbers ? ranges(present as number[], 5) : null;

  let maxImportance = 0;
  if (importanceCol >= 0) for (const row of rows) if (typeof row[importanceCol] === "number") maxImportance = Math.max(maxImportance, row[importanceCol] as number);

  const nodes: GraphNode<Record<string, unknown>>[] = rows.map((row, i) => {
    const node: GraphNode<Record<string, unknown>> = { id: ids[i] };
    const label = labelCol >= 0 ? row[labelCol] : null;
    if (label !== null && label !== undefined && label !== "") node.caption = String(label);
    const v = colorCol >= 0 ? row[colorCol] : null;
    if (v !== null && v !== undefined && v !== "") {
      if (areColors) {
        if (!WHITE.test(v as string)) node.color = v as string;
      }
      else node.category = rangeOf ? rangeOf(v as number) : String(v);
      const own = file.palette?.[String(v)];
      if (own && HEX.test(own)) node.color = own;
    }
    const importance = importanceCol >= 0 ? row[importanceCol] : null;
    if (typeof importance === "number" && importance >= 0 && maxImportance > 0) {
      node.size = 8 + 22 * Math.sqrt(importance / maxImportance);
    }
    const data: Record<string, unknown> = {};
    fields.forEach((f, c) => {
      if (c !== idCol && c !== labelCol && !f.startsWith("_") && row[c] !== null && row[c] !== undefined) data[f] = row[c];
    });
    node.data = data;
    return node;
  });

  const links = file.links ?? [];
  const count = Math.floor(links.length / 2);
  const colored = file.linkData !== undefined && file.linkColors !== undefined && count <= MAX_COLORED_LINKS;
  const edges: GraphEdge[] = [];
  for (let k = 0; k < count; k++) {
    const a = links[2 * k];
    const b = links[2 * k + 1];
    if (!(a >= 0 && a < ids.length && b >= 0 && b < ids.length)) continue;
    const edge: GraphEdge = { from: ids[a], to: ids[b] };
    const value = file.linkData?.[k];
    if (colored && value !== null && value !== undefined) {
      const color = file.linkColors === "self" ? String(value) : file.linkColors![String(value)];
      if (color && HEX.test(color)) edge.color = color;
      if (typeof value === "string" && !HEX.test(value)) edge.caption = value;
    }
    edges.push(edge);
  }
  return { nodes, edges };
}

/** Splits numbers into `n` ranges of about as many values each; returns what a value's range is called. */
function ranges(values: number[], n: number): (v: number) => string {
  const sorted = [...values].sort((a, b) => a - b);
  const cuts: number[] = [];
  for (let i = 1; i < n; i++) cuts.push(sorted[Math.floor((sorted.length * i) / n)]);
  const bounds = [...new Set([sorted[0], ...cuts, sorted[sorted.length - 1]])];
  const fmt = (x: number) => (Math.abs(x) >= 1000 ? Math.round(x).toLocaleString("en-US") : String(Math.round(x * 100) / 100));
  return (v: number) => {
    let i = 0;
    while (i < bounds.length - 2 && v >= bounds[i + 1]) i++;
    return bounds.length < 2 ? fmt(bounds[0]) : `${fmt(bounds[i])}–${fmt(bounds[i + 1])}`;
  };
}

const cache = new Map<string, Promise<VivaGraphFile>>();

/** Fetches one of `vivaGraphs` (once: later calls share it). */
export function loadVivaGraph(id: string): Promise<VivaGraphFile> {
  let file = cache.get(id);
  if (!file) {
    file = fetch(`${DATA_URL}${id}.json`).then(async (res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()) as VivaGraphFile;
    });
    file.catch(() => cache.delete(id)); // a failed fetch can be tried again
    cache.set(id, file);
  }
  return file;
}
