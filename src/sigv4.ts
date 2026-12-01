/**
 * AWS Signature Version 4, for Neptune's IAM database authentication: signs an HTTP request with the
 * caller's AWS credentials, through WebCrypto (`crypto.subtle`), which NSH, browsers and Node all have.
 *
 * Only the headers given are signed, with `host` and `x-amz-date` (and `x-amz-security-token` for
 * temporary credentials) added; leave out any header the HTTP stack may rewrite on the way.
 */

/** AWS credentials: an access key, and a session token with temporary ones (from STS, SSO or a role). */
export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export interface SignOptions {
  /** e.g. `"us-east-1"`. */
  region: string;
  /** `"neptune-db"` for Neptune Database, `"neptune-graph"` for Neptune Analytics. */
  service: string;
  credentials: AwsCredentials;
  /** The signing time; now by default. */
  date?: Date;
}

export interface SignableRequest {
  method: string;
  url: string;
  /** Headers to sign; `host`, `x-amz-date` and `x-amz-security-token` are added. */
  headers?: Record<string, string>;
  body?: string;
}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += b.toString(16).padStart(2, "0");
  return s;
}

async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

async function hmac(key: ArrayBuffer | Uint8Array, text: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, encoder.encode(text));
}

/** RFC 3986 percent-encoding: everything but unreserved characters (encodeURIComponent leaves !'()* alone). */
function encodeRfc3986(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Decodes a percent-encoded URI segment, falling back to the raw text on malformed escape sequences. */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Collapses redundant slashes and applies SigV4 non-S3 double URI encoding per segment. */
function canonicalUri(pathname: string): string {
  const normalized = (pathname || "/").replace(/\/{2,}/g, "/");
  return normalized
    .split("/")
    .map((seg) => encodeRfc3986(encodeRfc3986(safeDecode(seg))))
    .join("/");
}

function normalizeHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

/** `20150830T123600Z`. */
function amzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** The headers to add to the request: `Authorization`, `X-Amz-Date` and, with a session token, `X-Amz-Security-Token`. */
export async function signRequest(request: SignableRequest, options: SignOptions): Promise<Record<string, string>> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("signRequest: WebCrypto (crypto.subtle) is unavailable (on the web, HTTPS or localhost is required)");
  }
  const { region, service, credentials } = options;
  if (!credentials || typeof credentials.accessKeyId !== "string" || credentials.accessKeyId.trim() === "") {
    throw new Error("signRequest: credentials.accessKeyId must be a non-empty string");
  }
  if (typeof credentials.secretAccessKey !== "string" || credentials.secretAccessKey.trim() === "") {
    throw new Error("signRequest: credentials.secretAccessKey must be a non-empty string");
  }
  if (typeof region !== "string" || region.trim() === "") {
    throw new Error("signRequest: region must be a non-empty string");
  }
  if (typeof service !== "string" || service.trim() === "") {
    throw new Error("signRequest: service must be a non-empty string");
  }
  const date = options.date ?? new Date();
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new Error("signRequest: date must be a valid Date");
  }

  const url = new URL(request.url);
  const stamp = amzDate(date);
  const day = stamp.slice(0, 8);
  const sessionToken = credentials.sessionToken ? normalizeHeaderValue(credentials.sessionToken) : "";

  const headers = new Map<string, string>();
  for (const [k, v] of Object.entries(request.headers ?? {})) {
    const name = k.toLowerCase();
    const val = normalizeHeaderValue(v);
    const prev = headers.get(name);
    headers.set(name, prev === undefined ? val : `${prev},${val}`);
  }
  headers.set("host", url.host);
  headers.set("x-amz-date", stamp);
  if (sessionToken) headers.set("x-amz-security-token", sessionToken);
  const names = [...headers.keys()].sort();
  const signedHeaders = names.join(";");

  // Non-S3 services normalize redundant slashes and double-encode each path segment; query parameters sorted by name, then value.
  const path = canonicalUri(url.pathname);
  const query = [...url.searchParams]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [
    request.method.toUpperCase(),
    path,
    query,
    names.map((n) => `${n}:${headers.get(n)}\n`).join(""),
    signedHeaders,
    await sha256Hex(request.body ?? ""),
  ].join("\n");

  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, await sha256Hex(canonical)].join("\n");
  let key = await hmac(encoder.encode(`AWS4${credentials.secretAccessKey}`), day);
  key = await hmac(key, region);
  key = await hmac(key, service);
  key = await hmac(key, "aws4_request");
  const signature = hex(await hmac(key, toSign));

  const out: Record<string, string> = {
    Authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "X-Amz-Date": stamp,
  };
  if (sessionToken) out["X-Amz-Security-Token"] = sessionToken;
  return out;
}
