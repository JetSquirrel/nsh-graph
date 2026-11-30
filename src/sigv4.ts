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

/** `20150830T123600Z`. */
function amzDate(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/** The headers to add to the request: `Authorization`, `X-Amz-Date` and, with a session token, `X-Amz-Security-Token`. */
export async function signRequest(request: SignableRequest, options: SignOptions): Promise<Record<string, string>> {
  const { region, service, credentials } = options;
  const url = new URL(request.url);
  const stamp = amzDate(options.date ?? new Date());
  const day = stamp.slice(0, 8);

  const headers = new Map<string, string>();
  for (const [k, v] of Object.entries(request.headers ?? {})) headers.set(k.toLowerCase(), v.trim().replace(/\s+/g, " "));
  headers.set("host", url.host);
  headers.set("x-amz-date", stamp);
  if (credentials.sessionToken) headers.set("x-amz-security-token", credentials.sessionToken);
  const names = [...headers.keys()].sort();
  const signedHeaders = names.join(";");

  // Paths are encoded once more (every service but S3); query parameters sorted by name, then value.
  const path = url.pathname.split("/").map(encodeRfc3986).join("/") || "/";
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
  if (credentials.sessionToken) out["X-Amz-Security-Token"] = credentials.sessionToken;
  return out;
}
