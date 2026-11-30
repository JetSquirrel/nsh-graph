/**
 * Amazon Neptune: query results as graph data, and a small HTTPS client.
 *
 * - `fromOpenCypher` reads openCypher results (Neptune Database's `/openCypher` endpoint, Neptune Analytics):
 *   nodes and relationships in Neptune's JSON (`~id`, `~labels`, `~start`, `~end`, `~type`, `~properties`),
 *   wherever they are in a row, in a list, a map or a path.
 * - `fromGremlin` reads Gremlin results (Neptune Database's `/gremlin` endpoint): vertices, edges, paths and
 *   `elementMap()` maps, in GraphSON 1, 2 or 3, typed or not.
 * - `createNeptuneClient` sends queries over HTTPS, signing them with SigV4 when IAM database
 *   authentication is on, and returns graph data.
 *
 * Nodes keep their labels and properties in `data`. An edge whose end the results don't include gets a
 * stand-in node with only its id (and category, when Gremlin names the end's label), so the edge still
 * shows; with `mergeGraphData`, a stand-in never overwrites a node already shown.
 *
 * Plain TypeScript: the client uses `fetch` and WebCrypto, which NSH, browsers and Node all have.
 */
import { signRequest, type AwsCredentials } from "./sigv4";
import type { GraphData, GraphEdge, GraphNode } from "./types";

/** A Neptune node (openCypher) or vertex (Gremlin), as `GraphNode.data` holds it. */
export interface NeptuneNode {
  id: string;
  /** Its labels: openCypher's `~labels`, or a Gremlin label split at `::` (Neptune's multiple labels). */
  labels: string[];
  properties: Record<string, unknown>;
}

/** A Neptune relationship (openCypher) or edge (Gremlin), as `GraphEdge.data` holds it. */
export interface NeptuneEdge {
  id: string;
  /** The relationship type, or the edge label. */
  type: string;
  from: string;
  to: string;
  properties: Record<string, unknown>;
}

export type NeptuneGraph = GraphData<NeptuneNode, NeptuneEdge>;

/** How Neptune's nodes and edges become the view's. */
export interface NeptuneMapping {
  /**
   * A node's caption: the first of these properties it has (default `caption`, `name`, `title`, `code`), or
   * what this returns. Without one the view shows the id.
   */
  caption?: readonly string[] | ((node: NeptuneNode) => string | undefined);
  /** A node's category, which colors it with `colorBy: "category"`. Default: its first label. */
  category?: (node: NeptuneNode) => string | undefined;
  /**
   * A node's group (hulls, clustering, `colorBy: "group"`): this property, such as the community a Neptune
   * Analytics Louvain run wrote, or what this returns.
   */
  group?: string | ((node: NeptuneNode) => string | undefined);
  /** An edge's caption, drawn with `edgeLabels`. Default: its type (label). */
  edgeCaption?: (edge: NeptuneEdge) => string | undefined;
  /** Add a stand-in node for an edge end the results don't include (default true), so the edge still shows. */
  endpoints?: boolean;
}

export const DEFAULT_CAPTION_KEYS: readonly string[] = ["caption", "name", "title", "code"];

type Obj = Record<string | symbol, unknown>;
const isObject = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
/** Results nest a few levels; this only stops a pathological input from overflowing the stack. */
const MAX_DEPTH = 100;

function idOf(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (isObject(v)) return JSON.stringify(v);
  return undefined;
}

/** A property's value as text, for captions and groups: the first value of a multi-valued property. */
function text(v: unknown): string | undefined {
  if (Array.isArray(v)) return text(v[0]);
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return undefined;
}

/** Collects nodes and edges once each (by id), in the order they first appear. */
class Collector {
  private nodes = new Map<string, GraphNode<NeptuneNode>>();
  private stubs = new Set<string>();
  private edges = new Map<string, GraphEdge<NeptuneEdge>>();
  constructor(private mapping: NeptuneMapping) {}

  node(n: NeptuneNode) {
    if (this.nodes.has(n.id) && !this.stubs.has(n.id)) return;
    const m = this.mapping;
    const caption =
      typeof m.caption === "function"
        ? m.caption(n)
        : (m.caption ?? DEFAULT_CAPTION_KEYS).map((k) => text(n.properties[k])).find((c) => c !== undefined);
    const category = m.category ? m.category(n) : n.labels[0];
    const group = typeof m.group === "function" ? m.group(n) : m.group !== undefined ? text(n.properties[m.group]) : undefined;
    const node: GraphNode<NeptuneNode> = { id: n.id, data: n };
    if (caption !== undefined) node.caption = caption;
    if (category !== undefined) node.category = category;
    if (group !== undefined) node.group = group;
    this.nodes.set(n.id, node);
    this.stubs.delete(n.id);
  }

  edge(e: NeptuneEdge, fromLabel?: string, toLabel?: string) {
    if (this.edges.has(e.id)) return;
    const caption = this.mapping.edgeCaption ? this.mapping.edgeCaption(e) : e.type;
    const edge: GraphEdge<NeptuneEdge> = { id: e.id, from: e.from, to: e.to, data: e };
    if (caption !== undefined) edge.caption = caption;
    this.edges.set(e.id, edge);
    if (this.mapping.endpoints ?? true) {
      this.stub(e.from, fromLabel);
      this.stub(e.to, toLabel);
    }
  }

  /** A stand-in for a node the results only name: only the keys known, so merging it never hides more. */
  private stub(id: string, label: string | undefined) {
    if (this.nodes.has(id)) return;
    const category = label?.split("::")[0];
    this.nodes.set(id, category ? { id, category } : { id });
    this.stubs.add(id);
  }

  graph(): NeptuneGraph {
    return { nodes: [...this.nodes.values()], edges: [...this.edges.values()] };
  }
}

// ---------------------------------------------------------------------------------------------
// openCypher

/**
 * The nodes and relationships in an openCypher result: a response body (`{ results: [...] }`), its rows,
 * or any value from them.
 */
export function fromOpenCypher(result: unknown, mapping: NeptuneMapping = {}): NeptuneGraph {
  const c = new Collector(mapping);
  const visit = (v: unknown, depth: number) => {
    if (depth > MAX_DEPTH) return;
    if (Array.isArray(v)) {
      for (const x of v) visit(x, depth + 1);
      return;
    }
    if (!isObject(v)) return;
    const kind = v["~entityType"];
    const id = idOf(v["~id"]);
    const properties = isObject(v["~properties"]) ? (v["~properties"] as Record<string, unknown>) : {};
    if (id !== undefined && (kind === "node" || (kind === undefined && Array.isArray(v["~labels"])))) {
      const labels = Array.isArray(v["~labels"]) ? v["~labels"].filter((l): l is string => typeof l === "string") : [];
      c.node({ id, labels, properties });
      return;
    }
    if (id !== undefined && (kind === "relationship" || (kind === undefined && "~start" in v && "~end" in v))) {
      const from = idOf(v["~start"]);
      const to = idOf(v["~end"]);
      if (from !== undefined && to !== undefined) c.edge({ id, type: typeof v["~type"] === "string" ? v["~type"] : "", from, to, properties });
      return;
    }
    for (const x of Object.values(v)) visit(x, depth + 1);
  };
  visit(result, 0);
  return c.graph();
}

// ---------------------------------------------------------------------------------------------
// Gremlin

/** What a typed GraphSON value was, kept on the plain value it becomes. */
const KIND = Symbol("graphson");

/** GraphSON 2/3 without its type wrappers (`{"@type": "g:Int64", "@value": 1}` → 1); vertices, edges, paths and properties marked. */
function untype(v: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return undefined;
  if (Array.isArray(v)) return v.map((x) => untype(x, depth + 1));
  if (!isObject(v)) return v;
  const type = v["@type"];
  if (typeof type === "string" && "@value" in v) {
    const value = v["@value"];
    const list = Array.isArray(value) ? value : [];
    switch (type) {
      case "g:List":
      case "g:Set":
        return list.map((x) => untype(x, depth + 1));
      case "g:BulkSet":
        // [item, count, item, count, ...]: each item once.
        return list.filter((_, i) => i % 2 === 0).map((x) => untype(x, depth + 1));
      case "g:Map": {
        // [key, value, key, value, ...]. Keys that aren't text (a vertex, from group().by()) keep the pairs.
        const pairs: [unknown, unknown][] = [];
        for (let i = 0; i + 1 < list.length; i += 2) pairs.push([untype(list[i], depth + 1), untype(list[i + 1], depth + 1)]);
        if (!pairs.every(([k]) => typeof k === "string" || typeof k === "number")) return pairs;
        return Object.fromEntries(pairs);
      }
      case "g:Vertex":
      case "g:Edge":
      case "g:Path":
      case "g:VertexProperty":
      case "g:Property": {
        const plain = untype(value, depth + 1);
        return isObject(plain) ? { ...plain, [KIND]: type } : plain;
      }
      case "g:Traverser":
        return untype(isObject(value) ? value.value : value, depth + 1);
      default:
        // Numbers, dates, UUIDs, T and Direction tokens: their value.
        return untype(value, depth + 1);
    }
  }
  const out: Obj = {};
  for (const [k, x] of Object.entries(v)) out[k] = untype(x, depth + 1);
  return out;
}

/** A property as GraphSON gives it: `{key, value}`, `{id, value, label}` or the value itself. */
const valueOf = (p: unknown) => (isObject(p) && "value" in p ? p.value : p);

/** An element's properties: GraphSON's `properties` (lists of vertex properties, or edge properties), else its other keys (`elementMap()`, `valueMap(true)`). */
function propertiesOf(v: Obj, skip: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const props = v.properties;
  if (isObject(props)) {
    for (const [k, p] of Object.entries(props)) out[k] = Array.isArray(p) ? (p.length === 1 ? valueOf(p[0]) : p.map(valueOf)) : valueOf(p);
    return out;
  }
  for (const [k, p] of Object.entries(v)) {
    if (skip.includes(k)) continue;
    out[k] = Array.isArray(p) && p.length === 1 ? p[0] : p;
  }
  return out;
}

const labelsOf = (label: unknown) => (typeof label === "string" && label !== "" ? label.split("::") : []);

/**
 * The vertices and edges in a Gremlin result: a response body from Neptune's `/gremlin` endpoint (GraphSON 3
 * typed or `types=false`, 2 or 1), its `result.data`, or any value from it, including paths (`path()`) and
 * `elementMap()` maps.
 */
export function fromGremlin(result: unknown, mapping: NeptuneMapping = {}): NeptuneGraph {
  const c = new Collector(mapping);
  const visit = (v: unknown, depth: number) => {
    if (depth > MAX_DEPTH) return;
    if (Array.isArray(v)) {
      for (const x of v) visit(x, depth + 1);
      return;
    }
    if (!isObject(v)) return;
    const typed = v[KIND];
    const kind = typed ?? (v.type === "vertex" ? "g:Vertex" : v.type === "edge" ? "g:Edge" : undefined);
    const id = idOf(v.id);
    if (kind === "g:VertexProperty" || kind === "g:Property") return;
    if (kind === "g:Path" || (kind === undefined && Array.isArray(v.objects) && "labels" in v)) {
      visit(v.objects, depth + 1);
      return;
    }
    if (id !== undefined && (kind === "g:Edge" || (kind === undefined && "outV" in v && "inV" in v))) {
      const from = idOf(isObject(v.outV) ? v.outV.id : v.outV);
      const to = idOf(isObject(v.inV) ? v.inV.id : v.inV);
      if (from === undefined || to === undefined) return;
      const properties = propertiesOf(v, ["id", "label", "type", "inV", "outV", "inVLabel", "outVLabel"]);
      c.edge({ id, type: typeof v.label === "string" ? v.label : "", from, to, properties }, text(v.outVLabel), text(v.inVLabel));
      return;
    }
    if (id !== undefined && kind === undefined && isObject(v.IN) && isObject(v.OUT) && typeof v.label === "string") {
      // An edge's elementMap(): its ends are maps of their id and label.
      const from = idOf(v.OUT.id);
      const to = idOf(v.IN.id);
      if (from === undefined || to === undefined) return;
      c.edge({ id, type: v.label, from, to, properties: propertiesOf(v, ["id", "label", "IN", "OUT"]) }, text(v.OUT.label), text(v.IN.label));
      return;
    }
    // A vertex, or a vertex's elementMap(); a vertex property ({id, value, label}) on its own is not one.
    if (id !== undefined && (kind === "g:Vertex" || (kind === undefined && typeof v.label === "string" && !("value" in v)))) {
      c.node({ id, labels: labelsOf(v.label), properties: propertiesOf(v, ["id", "label", "type"]) });
      return;
    }
    for (const x of Object.values(v)) visit(x, depth + 1);
  };
  visit(untype(result), 0);
  return c.graph();
}

// ---------------------------------------------------------------------------------------------
// Client

export interface NeptuneClientOptions extends NeptuneMapping {
  /**
   * Neptune Database: the cluster or instance endpoint with its port, e.g.
   * `https://my-db.cluster-abc.us-east-1.neptune.amazonaws.com:8182`. Neptune Analytics: the graph's endpoint,
   * e.g. `https://g-0123456789.us-east-1.neptune-graph.amazonaws.com`.
   */
  endpoint: string;
  /** `"database"` (default) or `"analytics"` (a Neptune Analytics graph: openCypher only). */
  kind?: "database" | "analytics";
  /** With IAM database authentication on: requests are signed with SigV4. A function is asked on every request, so it can refresh temporary credentials. */
  iam?: {
    region: string;
    credentials: AwsCredentials | (() => AwsCredentials | Promise<AwsCredentials>);
  };
  /** Neptune Analytics' graph identifier (`g-…`). Default: the first part of the endpoint's host name. */
  graphId?: string;
  /** Extra request headers (sent unsigned). */
  headers?: Record<string, string>;
  /** The `fetch` to use. Default: the global one. */
  fetch?: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
}

export interface NeptuneClient {
  /** Runs an openCypher query and returns the nodes and relationships in its results. */
  openCypher(query: string, parameters?: Record<string, unknown>): Promise<NeptuneGraph>;
  /** Runs a Gremlin query (Neptune Database) and returns the vertices and edges in its results. */
  gremlin(query: string): Promise<NeptuneGraph>;
  /** A node with its neighbors and the relationships to them (openCypher), at most `limit` of them: for `onNodeActivate`. */
  neighbors(id: string, limit?: number): Promise<NeptuneGraph>;
  /** Runs an openCypher query and returns the response body as is (for tables, counts, aggregates). */
  openCypherJson(query: string, parameters?: Record<string, unknown>): Promise<unknown>;
  /** Runs a Gremlin query and returns the response body as is. */
  gremlinJson(query: string): Promise<unknown>;
}

/** A request Neptune refused or failed: its HTTP status, Neptune's error code (`MalformedQueryException`…) and message. */
export class NeptuneError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
    this.name = "NeptuneError";
  }
}

/** Neptune's HTTPS endpoints: openCypher and Gremlin queries in, graph data out. */
export function createNeptuneClient(options: NeptuneClientOptions): NeptuneClient {
  const endpoint = options.endpoint.replace(/\/+$/, "");
  const analytics = options.kind === "analytics";

  const send = async (path: string, body: string, contentType: string, accept: string, extra: Record<string, string> = {}) => {
    const url = endpoint + path;
    const headers: Record<string, string> = { "Content-Type": contentType, Accept: accept, ...extra, ...options.headers };
    if (options.iam) {
      // Signed: the host, the time and the body. The other headers go unsigned, so nothing that rewrites them on
      // the way (a charset added to Content-Type, say) breaks the signature.
      const { region, credentials } = options.iam;
      const creds = typeof credentials === "function" ? await credentials() : credentials;
      Object.assign(headers, await signRequest({ method: "POST", url, body }, { region, service: analytics ? "neptune-graph" : "neptune-db", credentials: creds }));
    }
    const res = options.fetch ? await options.fetch(url, { method: "POST", headers, body }) : await fetch(url, { method: "POST", headers, body });
    const raw = await res.text();
    let json: unknown = raw;
    try {
      json = raw === "" ? null : JSON.parse(raw);
    } catch {
      // Not JSON (a proxy's error page, say): keep the text.
    }
    if (!res.ok) {
      const err = isObject(json) ? json : {};
      const message = text(err.detailedMessage) ?? text(err.message) ?? (typeof json === "string" && json ? json : `HTTP ${res.status}`);
      throw new NeptuneError(res.status, text(err.code), message, json);
    }
    return json;
  };

  const openCypherJson = (query: string, parameters?: Record<string, unknown>) => {
    if (analytics) {
      // Neptune Analytics' ExecuteQuery: a JSON body, the graph named in a header.
      const graphId = options.graphId ?? new URL(endpoint).hostname.split(".")[0];
      const body = JSON.stringify(parameters ? { query, language: "OPEN_CYPHER", parameters } : { query, language: "OPEN_CYPHER" });
      return send("/queries", body, "application/json", "application/json", { graphIdentifier: graphId });
    }
    const form = new URLSearchParams({ query });
    if (parameters) form.set("parameters", JSON.stringify(parameters));
    return send("/openCypher", form.toString(), "application/x-www-form-urlencoded", "application/json");
  };

  const gremlinJson = (query: string) => {
    if (analytics) return Promise.reject(new Error("Neptune Analytics runs openCypher, not Gremlin"));
    // Neptune recommends untyped GraphSON 3 over HTTP; fromGremlin reads the typed forms too.
    return send("/gremlin", JSON.stringify({ gremlin: query }), "application/json", "application/vnd.gremlin-v3.0+json;types=false");
  };

  return {
    openCypherJson,
    gremlinJson,
    openCypher: async (query, parameters) => fromOpenCypher(await openCypherJson(query, parameters), options),
    gremlin: async (query) => fromGremlin(await gremlinJson(query), options),
    neighbors: async (id, limit = 100) => {
      const n = Math.max(1, Math.min(10_000, Math.floor(limit)));
      if (!Number.isFinite(n)) throw new RangeError(`limit must be a number, not ${limit}`);
      // OPTIONAL MATCH: a node without relationships still comes back.
      const data = await openCypherJson(`MATCH (n) WHERE id(n) = $id OPTIONAL MATCH (n)-[r]-(m) RETURN n, r, m LIMIT ${n}`, { id });
      return fromOpenCypher(data, options);
    },
  };
}
