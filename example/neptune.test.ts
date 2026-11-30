import { describe, expect, test } from "nsh/test";
import { GraphEngine, mergeGraphData } from "../src/engine";
import { createNeptuneClient, fromGremlin, fromOpenCypher, NeptuneError } from "../src/neptune";
import { signRequest } from "../src/sigv4";

// openCypher results in the shapes Neptune's docs show (access-graph-opencypher-queries).
const sea = {
  "~id": "22",
  "~entityType": "node",
  "~labels": ["airport"],
  "~properties": { desc: "Seattle-Tacoma", city: "Seattle", code: "SEA", runways: 3, region: "US-WA" },
};
const anc = { "~id": "151", "~entityType": "node", "~labels": ["airport"], "~properties": { desc: "Anchorage", city: "Anchorage", code: "ANC", region: "US-AK" } };
const route = { "~id": "7389", "~entityType": "relationship", "~start": "22", "~end": "151", "~type": "route", "~properties": { dist: 956 } };

describe("fromOpenCypher", () => {
  test("a node: its first label is the category, a known property the caption, the rest in data", () => {
    const g = fromOpenCypher({ results: [{ a: sea }] });
    expect(g.edges).toEqual([]);
    expect(g.nodes).toEqual([{ id: "22", caption: "SEA", category: "airport", data: { id: "22", labels: ["airport"], properties: sea["~properties"] } }]);
  });

  test("a relationship alone: its ends become stand-in nodes with only their ids", () => {
    const g = fromOpenCypher({ results: [{ r: route }] });
    expect(g.edges).toEqual([{ id: "7389", from: "22", to: "151", caption: "route", data: { id: "7389", type: "route", from: "22", to: "151", properties: { dist: 956 } } }]);
    expect(g.nodes).toEqual([{ id: "22" }, { id: "151" }]);
    expect(fromOpenCypher({ results: [{ r: route }] }, { endpoints: false }).nodes).toEqual([]);
  });

  test("a path, rows repeating nodes, lists and maps: every node and relationship once, in order of appearance", () => {
    const g = fromOpenCypher({
      results: [
        { p: [sea, route, anc] },
        { n: sea, count: 3, names: ["SEA"], m: { both: [anc, sea] } },
        { nodes: [[anc]], rels: [route] },
      ],
    });
    expect(g.nodes.map((n) => n.id)).toEqual(["22", "151"]);
    // The stand-in for 151 (made at the relationship) gave way to the node itself.
    expect(g.nodes[1]).toEqual({ id: "151", caption: "ANC", category: "airport", data: { id: "151", labels: ["airport"], properties: anc["~properties"] } });
    expect(g.edges.map((e) => e.id)).toEqual(["7389"]);
  });

  test("multiple labels, captions, categories, groups and edge captions as the app maps them", () => {
    const person = { "~id": "p1", "~entityType": "node", "~labels": ["Person", "Employee"], "~properties": { name: "Ada", community: 4, email: "ada@example.com" } };
    expect(fromOpenCypher([person]).nodes[0]).toMatchObject({ caption: "Ada", category: "Person", data: { labels: ["Person", "Employee"] } });
    const g = fromOpenCypher([person, route], {
      caption: ["email"],
      category: (n) => n.labels.at(-1),
      group: "community",
      edgeCaption: (e) => `${e.type} ${e.properties.dist}`,
    });
    expect(g.nodes[0]).toMatchObject({ caption: "ada@example.com", category: "Employee", group: "4" });
    expect(g.edges[0].caption).toBe("route 956");
    expect(fromOpenCypher([person], { caption: (n) => n.id.toUpperCase() }).nodes[0].caption).toBe("P1");
    // No caption property: none set, and the view falls back to the id.
    expect("caption" in fromOpenCypher([{ ...person, "~properties": {} }]).nodes[0]).toBe(false);
  });

  test("malformed input is skipped, not thrown on", () => {
    const g = fromOpenCypher({
      results: [null, 7, "x", { "~entityType": "node" }, { "~id": "r", "~entityType": "relationship", "~start": "a" }, { n: { "~id": 5, "~labels": [1, "L"] } }],
    });
    expect(g.nodes).toEqual([{ id: "5", category: "L", data: { id: "5", labels: ["L"], properties: {} } }]);
    expect(g.edges).toEqual([]);
    expect(fromOpenCypher(undefined)).toEqual({ nodes: [], edges: [] });
    let deep: unknown = [sea];
    for (let i = 0; i < 10_000; i++) deep = [deep];
    expect(fromOpenCypher(deep).nodes).toEqual([]);
  });

  test("merging a result with stand-ins keeps the nodes already shown", () => {
    const shown = fromOpenCypher([sea, anc]);
    const more = fromOpenCypher([route]);
    const merged = mergeGraphData(shown, more);
    expect(merged.nodes.map((n) => n.caption)).toEqual(["SEA", "ANC"]);
    expect(merged.edges.length).toBe(1);
  });

  test("the view takes the result as data", () => {
    const e = new GraphEngine({ layout: "grid" });
    e.setSize(800, 600);
    e.setData(fromOpenCypher({ results: [{ p: [sea, route, anc] }] }));
    expect(e.nodes.map((n) => n.id)).toEqual(["22", "151"]);
    expect(e.edges.length).toBe(1);
    expect(e.legend(["#111", "#222"]).map((l) => l.key)).toEqual(["airport"]);
  });
});

// GraphSON 3 as TinkerPop documents it, in a Gremlin Server response envelope.
const int = (n: number) => ({ "@type": "g:Int32", "@value": n });
const long = (n: number) => ({ "@type": "g:Int64", "@value": n });
const vp = (id: number, label: string, value: unknown) => ({ "@type": "g:VertexProperty", "@value": { id: long(id), value, label } });
const marko = {
  "@type": "g:Vertex",
  "@value": { id: int(1), label: "person", properties: { name: [vp(0, "name", "marko")], location: [vp(6, "location", "san diego"), vp(7, "location", "santa cruz")] } },
};
const gremlinSw = { "@type": "g:Vertex", "@value": { id: int(10), label: "software", properties: { name: [vp(4, "name", "gremlin")] } } };
const develops = {
  "@type": "g:Edge",
  "@value": {
    id: int(13), label: "develops", inVLabel: "software", outVLabel: "person", inV: int(10), outV: int(1),
    properties: { since: { "@type": "g:Property", "@value": { key: "since", value: int(2009) } } },
  },
};
const envelope = (data: unknown) => ({
  requestId: "d2d7c8f6-0000-4000-8000-000000000000",
  status: { message: "", code: 200, attributes: { "@type": "g:Map", "@value": [] } },
  result: { data: { "@type": "g:List", "@value": data }, meta: { "@type": "g:Map", "@value": [] } },
});
const T = (t: string) => ({ "@type": "g:T", "@value": t });
const dir = (d: string) => ({ "@type": "g:Direction", "@value": d });
const gmap = (...kv: unknown[]) => ({ "@type": "g:Map", "@value": kv });

describe("fromGremlin", () => {
  test("typed GraphSON 3: vertices with their properties, edges with theirs, typed numbers as numbers", () => {
    const g = fromGremlin(envelope([marko, develops]));
    expect(g.nodes[0]).toEqual({
      id: "1", caption: "marko", category: "person",
      data: { id: "1", labels: ["person"], properties: { name: "marko", location: ["san diego", "santa cruz"] } },
    });
    expect(g.edges).toEqual([{ id: "13", from: "1", to: "10", caption: "develops", data: { id: "13", type: "develops", from: "1", to: "10", properties: { since: 2009 } } }]);
    // The edge's other end: a stand-in with the label GraphSON gives for it.
    expect(g.nodes[1]).toEqual({ id: "10", category: "software" });
  });

  test("paths, bulk sets and maps keyed by vertices (group().by())", () => {
    const path = { "@type": "g:Path", "@value": { labels: { "@type": "g:List", "@value": [{ "@type": "g:Set", "@value": [] }] }, objects: { "@type": "g:List", "@value": [marko, develops, gremlinSw] } } };
    const g = fromGremlin(envelope([path]));
    expect(g.nodes.map((n) => [n.id, n.caption])).toEqual([["1", "marko"], ["10", "gremlin"]]);
    expect(g.edges.length).toBe(1);
    const bulk = fromGremlin({ "@type": "g:BulkSet", "@value": [marko, long(2), gremlinSw, long(1)] });
    expect(bulk.nodes.map((n) => n.id)).toEqual(["1", "10"]);
    const grouped = fromGremlin(gmap(marko, { "@type": "g:List", "@value": [gremlinSw] }));
    expect(grouped.nodes.map((n) => n.id)).toEqual(["1", "10"]);
  });

  test("elementMap(): vertices (with Neptune's multiple labels) and edges, with T and Direction keys", () => {
    const v = gmap(T("id"), "v1", T("label"), "airport::hub", "code", "SEA", "city", "Seattle");
    const e = gmap(T("id"), "e1", T("label"), "route", dir("IN"), gmap(T("id"), "v2", T("label"), "airport"), dir("OUT"), gmap(T("id"), "v1", T("label"), "airport"), "dist", int(956));
    const g = fromGremlin(envelope([v, e]));
    expect(g.nodes[0]).toEqual({ id: "v1", caption: "SEA", category: "airport", data: { id: "v1", labels: ["airport", "hub"], properties: { code: "SEA", city: "Seattle" } } });
    expect(g.edges[0]).toMatchObject({ id: "e1", from: "v1", to: "v2", caption: "route", data: { properties: { dist: 956 } } });
    expect(g.nodes[1]).toEqual({ id: "v2", category: "airport" });
  });

  test("untyped GraphSON 3 (types=false, what the client asks Neptune for) and GraphSON 1", () => {
    const untyped = {
      requestId: "x",
      status: { message: "", code: 200, attributes: {} },
      result: {
        data: [
          { id: "1", label: "person", properties: { name: [{ id: "p0", value: "marko", label: "name" }] } },
          { id: "13", label: "develops", inVLabel: "software", outVLabel: "person", inV: "10", outV: "1", properties: { since: { key: "since", value: 2009 } } },
          { id: "p9", value: "a vertex property on its own", label: "name" },
        ],
        meta: {},
      },
    };
    const a = fromGremlin(untyped);
    expect(a.nodes).toEqual([
      { id: "1", caption: "marko", category: "person", data: { id: "1", labels: ["person"], properties: { name: "marko" } } },
      { id: "10", category: "software" },
    ]);
    expect(a.edges[0]).toMatchObject({ id: "13", from: "1", to: "10", data: { properties: { since: 2009 } } });
    const v1 = [
      { id: 1, label: "person", type: "vertex", properties: { name: [{ id: 0, value: "marko" }] } },
      { id: 7, label: "knows", type: "edge", inVLabel: "person", outVLabel: "person", inV: 2, outV: 1, properties: { weight: 0.5 } },
    ];
    const b = fromGremlin(v1);
    expect(b.nodes.map((n) => [n.id, n.caption, n.category])).toEqual([["1", "marko", "person"], ["2", undefined, "person"]]);
    expect(b.edges[0]).toMatchObject({ id: "7", from: "1", to: "2", data: { properties: { weight: 0.5 } } });
  });

  test("scalars and empty results give an empty graph", () => {
    expect(fromGremlin(envelope([long(42), "x"]))).toEqual({ nodes: [], edges: [] });
    expect(fromGremlin({ requestId: "x", status: { code: 204 }, result: { data: null } })).toEqual({ nodes: [], edges: [] });
  });

  test("elementMap() vertices with a 'value' or 'properties' key are preserved, and user objects with 'value' are not unwrapped", () => {
    // Untyped elementMap() vertex with 'value' + sibling property, multi-label with only 'value',
    // and typed g:Map elementMap() with only 'value'.
    const untypedWithValue = { id: "v1", label: "Metric", name: "CPU", value: 98.5 };
    const multiLabelWithValue = { id: "v2", label: "Metric::Gauge", value: 7 };
    const typedMapWithValue = gmap(T("id"), "v3", T("label"), "Metric", "value", int(42));
    const standaloneVp = { id: "p9", value: "standalone", label: "name" };
    const g1 = fromGremlin([untypedWithValue, multiLabelWithValue, typedMapWithValue, standaloneVp]);
    expect(g1.nodes).toEqual([
      { id: "v1", caption: "CPU", category: "Metric", data: { id: "v1", labels: ["Metric"], properties: { name: "CPU", value: 98.5 } } },
      { id: "v2", category: "Metric", data: { id: "v2", labels: ["Metric", "Gauge"], properties: { value: 7 } } },
      { id: "v3", category: "Metric", data: { id: "v3", labels: ["Metric"], properties: { value: 42 } } },
    ]);

    // elementMap() vertices and edges that have a user map property literally named 'properties'.
    const withPropsAndSibling = { id: "c1", label: "Config", name: "App", properties: { env: "prod" } };
    const withPropsOnly = { id: "c2", label: "Config", properties: { env: "staging" } };
    const typedWithPropsOnly = gmap(T("id"), "c3", T("label"), "Config", "properties", gmap("env", "dev"));
    const edgeWithProps = {
      id: "e1",
      label: "USES",
      OUT: { id: "c1", label: "Config" },
      IN: { id: "c2", label: "Config" },
      properties: { mode: "ro" },
    };
    const g2 = fromGremlin([withPropsAndSibling, withPropsOnly, typedWithPropsOnly, edgeWithProps]);
    expect(g2.nodes).toEqual([
      { id: "c1", caption: "App", category: "Config", data: { id: "c1", labels: ["Config"], properties: { name: "App", properties: { env: "prod" } } } },
      { id: "c2", category: "Config", data: { id: "c2", labels: ["Config"], properties: { properties: { env: "staging" } } } },
      { id: "c3", category: "Config", data: { id: "c3", labels: ["Config"], properties: { properties: { env: "dev" } } } },
    ]);
    expect(g2.edges[0].data?.properties).toEqual({ properties: { mode: "ro" } });

    // A user object property containing a 'value' key inside a GraphSON vertex or edge is not unwrapped.
    const sensor = {
      "@type": "g:Vertex",
      "@value": { id: "s1", label: "Sensor", properties: { reading: [vp(1, "reading", { value: 42, unit: "kg" })] } },
    };
    const link = {
      id: "e2",
      label: "MEASURES",
      inV: "s1",
      outV: "s1",
      properties: { reading: { value: 42, unit: "kg" } },
    };
    const g3 = fromGremlin([sensor, link]);
    expect(g3.nodes[0].data?.properties).toEqual({ reading: { value: 42, unit: "kg" } });
    expect(g3.edges[0].data?.properties).toEqual({ reading: { value: 42, unit: "kg" } });
  });

  test("untrusted __proto__, constructor, and prototype keys do not mutate prototypes", () => {
    const rawGremlin = JSON.parse(
      '[{"id":"v1","label":"Item","name":"Safe","__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2}}]',
    );
    const g1 = fromGremlin(rawGremlin);
    const props1 = g1.nodes[0].data!.properties;
    expect(props1).toEqual({ name: "Safe" });
    expect(Object.getPrototypeOf(props1)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(props1, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(props1, "constructor")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(props1, "prototype")).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBe(undefined);

    const gMap = gmap(T("id"), "v2", T("label"), "Item", "name", "MapSafe", "__proto__", gmap("polluted", true), "constructor", "bad", "prototype", "bad");
    const props2 = fromGremlin(gMap).nodes[0].data!.properties;
    expect(props2).toEqual({ name: "MapSafe" });
    expect(Object.getPrototypeOf(props2)).toBe(Object.prototype);

    const rawCypher = JSON.parse(
      '{"results":[{"n":{"~id":"n1","~entityType":"node","~labels":["Item"],"~properties":{"name":"Safe","__proto__":{"polluted":true},"constructor":"x","prototype":"y"}}}]}',
    );
    const props3 = fromOpenCypher(rawCypher).nodes[0].data!.properties;
    expect(props3).toEqual({ name: "Safe" });
    expect(Object.getPrototypeOf(props3)).toBe(Object.prototype);
  });
});

describe("SigV4", () => {
  const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
  const date = new Date(Date.UTC(2015, 7, 30, 12, 36, 0));

  test("AWS's worked example (IAM ListUsers)", async () => {
    const h = await signRequest(
      { method: "GET", url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08", headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" } },
      { region: "us-east-1", service: "iam", credentials, date },
    );
    expect(h["X-Amz-Date"]).toBe("20150830T123600Z");
    expect(h.Authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
  });

  test("AWS's signature test suite: get-vanilla", async () => {
    const h = await signRequest({ method: "GET", url: "https://example.amazonaws.com/" }, { region: "us-east-1", service: "service", credentials, date });
    expect(h.Authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
  });

  test("a session token is trimmed, signed and sent", async () => {
    const h = await signRequest(
      { method: "POST", url: "https://db.example.com:8182/openCypher", body: "query=x" },
      { region: "us-east-1", service: "neptune-db", credentials: { ...credentials, sessionToken: "  TOKEN  " }, date },
    );
    expect(h["X-Amz-Security-Token"]).toBe("TOKEN");
    expect(h.Authorization).toContain("SignedHeaders=host;x-amz-date;x-amz-security-token,");
    const clean = await signRequest(
      { method: "POST", url: "https://db.example.com:8182/openCypher", body: "query=x" },
      { region: "us-east-1", service: "neptune-db", credentials: { ...credentials, sessionToken: "TOKEN" }, date },
    );
    expect(h.Authorization).toBe(clean.Authorization);

    const blank = await signRequest(
      { method: "POST", url: "https://db.example.com:8182/openCypher", body: "query=x" },
      { region: "us-east-1", service: "neptune-db", credentials: { ...credentials, sessionToken: "   " }, date },
    );
    expect(blank["X-Amz-Security-Token"]).toBe(undefined);
    expect(blank.Authorization).toContain("SignedHeaders=host;x-amz-date,");
  });

  test("canonical URI collapses redundant slashes, double-encodes segments, and preserves trailing slashes", async () => {
    // Redundant slashes collapse to a single slash while preserving trailing slash.
    const a = await signRequest({ method: "GET", url: "https://example.amazonaws.com/a//b///" }, { region: "us-east-1", service: "service", credentials, date });
    const b = await signRequest({ method: "GET", url: "https://example.amazonaws.com/a/b/" }, { region: "us-east-1", service: "service", credentials, date });
    const c = await signRequest({ method: "GET", url: "https://example.amazonaws.com/a/b" }, { region: "us-east-1", service: "service", credentials, date });
    expect(a.Authorization).toBe(b.Authorization);
    expect(b.Authorization).not.toBe(c.Authorization);

    // Reserved characters not encoded by URL (: + ( )) and their percent-encoded forms both decode then double-encode identically.
    const raw = await signRequest({ method: "GET", url: "https://example.amazonaws.com/a:b+c(d)/e f" }, { region: "us-east-1", service: "service", credentials, date });
    const encoded = await signRequest({ method: "GET", url: "https://example.amazonaws.com/a%3Ab%2Bc%28d%29/e%20f" }, { region: "us-east-1", service: "service", credentials, date });
    expect(raw.Authorization).toBe(encoded.Authorization);

    // Malformed percent-encoding falls back safely instead of throwing.
    const malformed = await signRequest({ method: "GET", url: "https://example.amazonaws.com/bad%ZZpath" }, { region: "us-east-1", service: "service", credentials, date });
    expect(malformed.Authorization).toMatch(/^AWS4-HMAC-SHA256 /);
  });

  test("duplicate headers differing only in case are comma-joined in canonical order", async () => {
    const dup = await signRequest(
      { method: "GET", url: "https://example.amazonaws.com/", headers: { "X-Custom": "  first  ", "x-custom": "second   val" } },
      { region: "us-east-1", service: "service", credentials, date },
    );
    const joined = await signRequest(
      { method: "GET", url: "https://example.amazonaws.com/", headers: { "x-custom": "first,second val" } },
      { region: "us-east-1", service: "service", credentials, date },
    );
    expect(dup.Authorization).toBe(joined.Authorization);
    expect(dup.Authorization).toContain("SignedHeaders=host;x-amz-date;x-custom,");
  });

  test("invalid credentials, region, service, or date throw clear errors", async () => {
    const expectReject = async (fn: () => Promise<unknown>, pattern: RegExp) => {
      let err: unknown = null;
      await fn().catch((e) => (err = e));
      expect(err instanceof Error).toBe(true);
      expect((err as Error).message).toMatch(pattern);
    };
    const req = { method: "GET", url: "https://example.amazonaws.com/" };
    await expectReject(() => signRequest(req, { region: "us-east-1", service: "s", credentials: { accessKeyId: "  ", secretAccessKey: "k" }, date }), /accessKeyId/);
    await expectReject(() => signRequest(req, { region: "us-east-1", service: "s", credentials: { accessKeyId: "id", secretAccessKey: "" }, date }), /secretAccessKey/);
    await expectReject(() => signRequest(req, { region: "", service: "s", credentials, date }), /region/);
    await expectReject(() => signRequest(req, { region: "us-east-1", service: " ", credentials, date }), /service/);
    await expectReject(() => signRequest(req, { region: "us-east-1", service: "s", credentials, date: new Date(NaN) }), /date/);
  });
});

/** A fetch that records requests and answers with `status` and `body`. */
function fakeFetch(answer: (url: string) => { status?: number; body: unknown }) {
  const calls: { url: string; method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }[] = [];
  const fetch = async (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => {
    calls.push({ url, ...init });
    const { status = 200, body } = answer(url);
    return { ok: status >= 200 && status < 300, status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) };
  };
  return { fetch, calls };
}

describe("createNeptuneClient", () => {
  const endpoint = "https://my-db.cluster-abc.us-east-1.neptune.amazonaws.com:8182";

  test("openCypher: POST /openCypher, query and parameters as form fields", async () => {
    const f = fakeFetch(() => ({ body: { results: [{ p: [sea, route, anc] }] } }));
    const client = createNeptuneClient({ endpoint: endpoint + "/", fetch: f.fetch });
    const g = await client.openCypher("MATCH p=(a)-[r]->(b) WHERE a.code = $code RETURN p", { code: "SEA" });
    expect(g.nodes.length).toBe(2);
    expect(g.edges.length).toBe(1);
    const [call] = f.calls;
    expect(call.url).toBe(endpoint + "/openCypher");
    expect(call.method).toBe("POST");
    expect(call.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(call.headers.Accept).toBe("application/json");
    expect(call.headers.Authorization).toBe(undefined);
    const form = new URLSearchParams(call.body);
    expect(form.get("query")).toBe("MATCH p=(a)-[r]->(b) WHERE a.code = $code RETURN p");
    expect(JSON.parse(form.get("parameters")!)).toEqual({ code: "SEA" });
    await client.openCypher("RETURN 1");
    expect(new URLSearchParams(f.calls[1].body).has("parameters")).toBe(false);
  });

  test("gremlin: POST /gremlin as JSON, asking for untyped GraphSON 3", async () => {
    const f = fakeFetch(() => ({ body: envelope([marko]) }));
    const client = createNeptuneClient({ endpoint, fetch: f.fetch, headers: { "X-Trace": "1" } });
    const g = await client.gremlin("g.V().limit(1)");
    expect(g.nodes[0].caption).toBe("marko");
    expect(f.calls[0].url).toBe(endpoint + "/gremlin");
    expect(JSON.parse(f.calls[0].body)).toEqual({ gremlin: "g.V().limit(1)" });
    expect(f.calls[0].headers.Accept).toBe("application/vnd.gremlin-v3.0+json;types=false");
    expect(f.calls[0].headers["X-Trace"]).toBe("1");
    expect(await client.gremlinJson("g.V().count()")).toEqual(envelope([marko]));
  });

  test("IAM: requests are signed for neptune-db, with credentials asked for on every request", async () => {
    const f = fakeFetch(() => ({ body: { results: [] } }));
    let asked = 0;
    const client = createNeptuneClient({
      endpoint,
      fetch: f.fetch,
      iam: { region: "us-east-1", credentials: async () => (asked++, { accessKeyId: "AKID", secretAccessKey: "secret", sessionToken: "tok" }) },
    });
    await client.openCypher("MATCH (n) RETURN n LIMIT 1");
    await client.gremlin("g.V().limit(1)");
    expect(asked).toBe(2);
    for (const call of f.calls) {
      const stamp = call.headers["X-Amz-Date"];
      expect(call.headers.Authorization).toMatch(
        new RegExp(`^AWS4-HMAC-SHA256 Credential=AKID/${stamp.slice(0, 8)}/us-east-1/neptune-db/aws4_request, SignedHeaders=host;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$`),
      );
      expect(call.headers["X-Amz-Security-Token"]).toBe("tok");
      // The signature is the one for this exact URL and body.
      const at = new Date(Date.UTC(+stamp.slice(0, 4), +stamp.slice(4, 6) - 1, +stamp.slice(6, 8), +stamp.slice(9, 11), +stamp.slice(11, 13), +stamp.slice(13, 15)));
      const again = await signRequest({ method: "POST", url: call.url, body: call.body }, { region: "us-east-1", service: "neptune-db", credentials: { accessKeyId: "AKID", secretAccessKey: "secret", sessionToken: "tok" }, date: at });
      expect(call.headers.Authorization).toBe(again.Authorization);
    }
  });

  test("Neptune Analytics: ExecuteQuery at /queries, signed for neptune-graph; no Gremlin", async () => {
    const f = fakeFetch(() => ({ body: { results: [{ n: sea }] } }));
    const client = createNeptuneClient({
      endpoint: "https://g-0123456789.us-east-2.neptune-graph.amazonaws.com",
      kind: "analytics",
      fetch: f.fetch,
      iam: { region: "us-east-2", credentials: { accessKeyId: "AKID", secretAccessKey: "secret" } },
    });
    const g = await client.openCypher("MATCH (n) WHERE n.code = $c RETURN n", { c: "SEA" });
    expect(g.nodes[0].id).toBe("22");
    const [call] = f.calls;
    expect(call.url).toBe("https://g-0123456789.us-east-2.neptune-graph.amazonaws.com/queries");
    expect(JSON.parse(call.body)).toEqual({ query: "MATCH (n) WHERE n.code = $c RETURN n", language: "OPEN_CYPHER", parameters: { c: "SEA" } });
    expect(call.headers.graphIdentifier).toBe("g-0123456789");
    expect(call.headers.Authorization).toContain("/us-east-2/neptune-graph/aws4_request, SignedHeaders=graphidentifier;host;x-amz-date,");
    const stamp = call.headers["X-Amz-Date"];
    const at = new Date(Date.UTC(+stamp.slice(0, 4), +stamp.slice(4, 6) - 1, +stamp.slice(6, 8), +stamp.slice(9, 11), +stamp.slice(11, 13), +stamp.slice(13, 15)));
    const expected = await signRequest(
      { method: "POST", url: call.url, body: call.body, headers: { graphIdentifier: "g-0123456789" } },
      { region: "us-east-2", service: "neptune-graph", credentials: { accessKeyId: "AKID", secretAccessKey: "secret" }, date: at },
    );
    expect(call.headers.Authorization).toBe(expected.Authorization);
    let error: unknown = null;
    await client.gremlin("g.V()").catch((e) => (error = e));
    expect(String(error)).toContain("openCypher, not Gremlin");
  });

  test("neighbors: the node, its relationships and neighbors, by id, with a whole-number limit", async () => {
    const f = fakeFetch(() => ({ body: { results: [{ n: sea, r: route, m: anc }] } }));
    const client = createNeptuneClient({ endpoint, fetch: f.fetch });
    const g = await client.neighbors("22");
    expect(g.nodes.map((n) => n.id)).toEqual(["22", "151"]);
    const form = new URLSearchParams(f.calls[0].body);
    expect(form.get("query")).toBe("MATCH (n) WHERE id(n) = $id OPTIONAL MATCH (n)-[r]-(m) RETURN n, r, m LIMIT 100");
    expect(JSON.parse(form.get("parameters")!)).toEqual({ id: "22" });
    await client.neighbors("22", 5.7);
    expect(new URLSearchParams(f.calls[1].body).get("query")).toContain("LIMIT 5");
    let error: unknown = null;
    await client.neighbors("22", NaN).catch((e) => (error = e));
    expect(error instanceof RangeError).toBe(true);
  });

  test("errors carry Neptune's code and message, AWS Analytics shapes, or non-JSON 200 failures", async () => {
    const f = fakeFetch((url) =>
      url.endsWith("/openCypher")
        ? { status: 400, body: { requestId: "r1", code: "MalformedQueryException", detailedMessage: "Invalid input 'X'" } }
        : { status: 502, body: "Bad gateway" },
    );
    const client = createNeptuneClient({ endpoint, fetch: f.fetch });
    let error: unknown = null;
    await client.openCypher("X").catch((e) => (error = e));
    expect(error instanceof NeptuneError).toBe(true);
    const e = error as NeptuneError;
    expect([e.status, e.code, e.message]).toEqual([400, "MalformedQueryException", "Invalid input 'X'"]);
    error = null;
    await client.gremlin("g.V()").catch((x) => (error = x));
    expect([(error as NeptuneError).status, (error as NeptuneError).message]).toEqual([502, "Bad gateway"]);

    // AWS / Neptune Analytics error shape (__type + capitalized Message).
    const fAws = fakeFetch(() => ({ status: 403, body: { __type: "AccessDeniedException", Message: "User is not authorized" } }));
    const awsClient = createNeptuneClient({ endpoint: "https://g-0123456789.us-east-2.neptune-graph.amazonaws.com", kind: "analytics", fetch: fAws.fetch });
    error = null;
    await awsClient.openCypher("RETURN 1").catch((x) => (error = x));
    expect(error instanceof NeptuneError).toBe(true);
    expect([(error as NeptuneError).status, (error as NeptuneError).code, (error as NeptuneError).message]).toEqual([
      403,
      "AccessDeniedException",
      "User is not authorized",
    ]);

    // Non-JSON 200 OK (e.g. proxy/SSO HTML page) throws NeptuneError instead of returning an empty graph.
    const fHtml = fakeFetch(() => ({ status: 200, body: "<html>Sign in</html>" }));
    const htmlClient = createNeptuneClient({ endpoint, fetch: fHtml.fetch });
    error = null;
    await htmlClient.openCypher("RETURN 1").catch((x) => (error = x));
    expect(error instanceof NeptuneError).toBe(true);
    expect([(error as NeptuneError).status, (error as NeptuneError).code, (error as NeptuneError).body]).toEqual([
      200,
      "InvalidJsonResponse",
      "<html>Sign in</html>",
    ]);

    // Empty 204/200 body still returns null cleanly.
    const fEmpty = fakeFetch(() => ({ status: 204, body: "" }));
    expect(await createNeptuneClient({ endpoint, fetch: fEmpty.fetch }).openCypherJson("RETURN 1")).toBe(null);
  });

  test("headers merge case-insensitively without duplicates across defaults, caller headers, and IAM signing", async () => {
    const f = fakeFetch(() => ({ body: { results: [] } }));
    const client = createNeptuneClient({
      endpoint,
      fetch: f.fetch,
      headers: {
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        authorization: "Bearer stale",
        "x-amz-date": "stale-date",
        "X-Trace": "42",
      },
      iam: { region: "us-east-1", credentials: { accessKeyId: "AKID", secretAccessKey: "secret" } },
    });
    await client.openCypher("RETURN 1");
    const h = f.calls[0].headers;
    const lowerKeys = Object.keys(h).map((k) => k.toLowerCase());
    expect(new Set(lowerKeys).size).toBe(lowerKeys.length);
    expect(h["content-type"]).toBe("application/x-www-form-urlencoded; charset=utf-8");
    expect("Content-Type" in h).toBe(false);
    expect("authorization" in h).toBe(false);
    expect("x-amz-date" in h).toBe(false);
    expect(h.Authorization).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(h["X-Amz-Date"]).toMatch(/^\d{8}T\d{6}Z$/);
    expect(h["X-Trace"]).toBe("42");
  });

  test("AbortSignal is forwarded to fetch across all query methods and omitted when unset", async () => {
    const f = fakeFetch(() => ({ body: { results: [] } }));
    const client = createNeptuneClient({ endpoint, fetch: f.fetch });
    const signal = typeof AbortController !== "undefined" ? new AbortController().signal : ({ aborted: false } as AbortSignal);
    await client.openCypher("RETURN 1", undefined, { signal });
    await client.gremlin("g.V().limit(0)", { signal });
    await client.neighbors("22", 10, { signal });
    await client.openCypherJson("RETURN 1", { a: 1 }, { signal });
    await client.gremlinJson("g.V().count()", { signal });
    await client.openCypher("RETURN 1");
    for (let i = 0; i < 5; i++) expect(f.calls[i].signal).toBe(signal);
    expect("signal" in f.calls[5]).toBe(false);
  });
});
