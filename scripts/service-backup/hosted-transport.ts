/** Read-only hosted transports for the off-account capture (ADR 0167).
 *
 * `restD1` answers the subset of the D1 binding the backup source uses through
 * the D1 REST query API; `s3R2` answers the subset of the R2 binding through
 * R2's S3 API. Both refuse every write before any request, independently of
 * the read-only tokens they are given. Errors name a status or code only:
 * never SQL parameters, object keys, response bodies or credentials. */
import { createHash, createHmac } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

function fail(code: string): never {
  throw new Error(code);
}

/** Paces requests below a fixed window budget and retries transient failures.
 * The Cloudflare API allows 1,200 requests per five minutes per user; the
 * default stays under it so a capture never trips the account-wide limit. */
export class RequestPacer {
  private readonly sent: number[] = [];
  requests = 0;
  constructor(
    private readonly budget = { requests: 1000, windowMs: 300_000 },
    private readonly now = () => Date.now(),
    private readonly wait: (ms: number) => Promise<unknown> = sleep,
  ) {}
  async slot() {
    while (true) {
      const time = this.now();
      while (this.sent.length && this.sent[0]! <= time - this.budget.windowMs) this.sent.shift();
      if (this.sent.length < this.budget.requests) {
        this.sent.push(time);
        this.requests++;
        return;
      }
      await this.wait(this.sent[0]! + this.budget.windowMs - time + 1);
    }
  }
  /** Retries 429 and 5xx (reads only), honoring Retry-After up to a minute. */
  async send(fetcher: Fetch, url: string, init: RequestInit, attempts = 6): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      await this.slot();
      let response: Response | undefined;
      try {
        response = await fetcher(url, init);
      } catch {
        if (attempt >= attempts) fail("hosted_transport_unreachable");
      }
      if (response && response.status !== 429 && response.status < 500) return response;
      if (attempt >= attempts) fail(`hosted_transport_status_${response?.status ?? 0}`);
      await response?.body?.cancel().catch(() => {});
      const retryAfter = Number(response?.headers.get("retry-after"));
      await this.wait(
        Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 60_000)
          : Math.min(500 * 2 ** attempt, 30_000),
      );
    }
  }
}

// Statements the capture may send: reads, schema PRAGMAs and the FK check.
const READ_PRAGMAS = new Set([
  "table_xinfo",
  "table_info",
  "foreign_key_list",
  "index_list",
  "index_info",
  "index_xinfo",
  "foreign_key_check",
]);
/** True only for a single read statement. Writes, setters and multi-statement
 * text are refused before a request is made. */
export function isReadOnlySql(sql: string) {
  const text = sql.trim();
  if (!text || text.includes(";")) return false;
  const pragma = /^PRAGMA\s+([a-z_]+)\s*(?:\(\s*"(?:[^"]|"")*"\s*\))?$/i.exec(text);
  if (pragma) return READ_PRAGMAS.has(pragma[1]!.toLowerCase());
  if (!/^(SELECT|WITH)\b/i.test(text)) return false;
  // Identifiers are quoted by the trusted reader; refuse write keywords outside quotes.
  const bare = text.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/g, " ");
  return !/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA)\b/i.test(
    bare,
  );
}

export interface RestD1Options {
  accountId: string;
  databaseId: string;
  token: string;
  fetch?: Fetch;
  pacer?: RequestPacer;
  baseUrl?: string;
}
type Param = string | number | null;
interface QueryResult {
  results?: unknown;
  success?: boolean;
  meta?: Record<string, unknown>;
}

/** D1 over `POST /accounts/{account}/d1/database/{id}/query|raw`. */
export function restD1(options: RestD1Options) {
  const fetcher = options.fetch ?? ((input, init) => fetch(input, init));
  const pacer = options.pacer ?? new RequestPacer();
  const base = `${options.baseUrl ?? "https://api.cloudflare.com/client/v4"}/accounts/${encodeURIComponent(options.accountId)}/d1/database/${encodeURIComponent(options.databaseId)}`;
  async function call(endpoint: "query" | "raw", body: unknown): Promise<QueryResult[]> {
    const response = await pacer.send(fetcher, `${base}/${endpoint}`, {
      method: "POST",
      headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    let parsed: { success?: boolean; result?: unknown; errors?: { message?: unknown }[] };
    try {
      parsed = (await response.json()) as typeof parsed;
    } catch {
      return fail(`hosted_d1_status_${response.status}`);
    }
    if (!response.ok || parsed.success !== true || !Array.isArray(parsed.result)) {
      // SQLite diagnostics name columns/offsets, never values (all values are
      // bound). The rowid probe needs the exact "no such column" text.
      const message = parsed.errors?.[0]?.message;
      if (typeof message === "string" && /^(?:D1_ERROR: )?no such column: _rowid_/.test(message))
        throw new Error(
          message.replace(/^(no such column: _rowid_(?: at offset [0-9]+)?).*$/, "$1"),
        );
      return fail(`hosted_d1_status_${response.status}`);
    }
    return parsed.result as QueryResult[];
  }
  function guard(sql: string) {
    if (!isReadOnlySql(sql)) fail("hosted_write_refused");
  }
  function statement(sql: string, params: Param[] = []) {
    guard(sql);
    const one = async () => {
      const [result] = await call("query", { sql, params: params.map(String) });
      if (!result || !Array.isArray(result.results)) fail("hosted_d1_result_invalid");
      return result;
    };
    const prepared = {
      sql,
      params,
      bind: (...values: Param[]) => {
        for (const value of values)
          if (value !== null && typeof value !== "string" && typeof value !== "number")
            fail("hosted_bind_unsupported");
        return statement(sql, values);
      },
      first: async <T>(column?: string) => {
        const row = ((await one()).results as Record<string, unknown>[])[0];
        if (!row) return null;
        return (column === undefined ? row : row[column]) as T;
      },
      all: async <T>() => {
        const result = await one();
        return { results: result.results as T[], success: true, meta: result.meta ?? {} };
      },
      raw: async () => {
        const [result] = await call("raw", { sql, params: params.map(String) });
        const rows = (result?.results as { rows?: unknown } | undefined)?.rows;
        if (!Array.isArray(rows)) fail("hosted_d1_result_invalid");
        return rows as unknown[][];
      },
      run: async () => fail("hosted_write_refused"),
    };
    return prepared;
  }
  const db = {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: readonly { sql: string; params: Param[] }[]) => {
      for (const item of statements) guard(item.sql);
      const results = await call("query", {
        batch: statements.map((item) => ({ sql: item.sql, params: item.params.map(String) })),
      });
      if (results.length !== statements.length) fail("hosted_d1_result_invalid");
      return results.map((result) => ({
        results: result.results,
        success: result.success !== false,
        meta: result.meta ?? {},
      }));
    },
    exec: async () => fail("hosted_write_refused"),
    dump: async () => fail("hosted_write_refused"),
    withSession: () => fail("hosted_session_unsupported"),
  };
  return { db: db as unknown as D1Database, pacer };
}

/** Observe a Time Travel bookmark and the API response clock (D1 Read). */
export async function d1BookmarkObservation(options: RestD1Options & { timestamp?: string }) {
  const fetcher = options.fetch ?? ((input, init) => fetch(input, init));
  const pacer = options.pacer ?? new RequestPacer();
  const url = new URL(
    `${options.baseUrl ?? "https://api.cloudflare.com/client/v4"}/accounts/${encodeURIComponent(options.accountId)}/d1/database/${encodeURIComponent(options.databaseId)}/time_travel/bookmark`,
  );
  if (options.timestamp) url.searchParams.set("timestamp", options.timestamp);
  const response = await pacer.send(fetcher, url.toString(), {
    method: "GET",
    headers: { authorization: `Bearer ${options.token}` },
  });
  const parsed = (await response.json().catch(() => ({}))) as {
    success?: boolean;
    result?: { bookmark?: unknown };
  };
  const bookmark = parsed.result?.bookmark;
  if (!response.ok || parsed.success !== true || typeof bookmark !== "string" || !bookmark)
    fail(`hosted_bookmark_status_${response.status}`);
  const time = Date.parse(response.headers.get("date") ?? "");
  return { bookmark, time: Number.isFinite(time) ? time : undefined };
}

export async function d1Bookmark(options: RestD1Options & { timestamp?: string }) {
  return (await d1BookmarkObservation(options)).bookmark;
}

// ---------------------------------------------------------------- S3 / SigV4

export interface S3Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
}
const hex = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const hmac = (key: Buffer | string, value: string) =>
  createHmac("sha256", key).update(value).digest();
/** RFC 3986 encoding as SigV4 requires; `/` stays literal in paths. */
export function s3Encode(value: string, keepSlash = false) {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(keepSlash ? /%2F/g : /$^/, "/");
}
/** AWS Signature Version 4 for an unsigned-body (empty) GET/HEAD request. */
export function signS3(
  request: {
    method: "GET" | "HEAD";
    url: URL;
    headers: Record<string, string>;
  },
  credentials: S3Credentials,
  date: Date,
) {
  const amzDate = date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const region = credentials.region ?? "auto";
  const payload = hex("");
  const headers: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(request.headers).map(([key, value]) => [key.toLowerCase(), value.trim()]),
    ),
    host: request.url.host,
    "x-amz-content-sha256": payload,
    "x-amz-date": amzDate,
  };
  const names = Object.keys(headers).sort();
  const query = [...request.url.searchParams.entries()]
    .map(([key, value]) => [s3Encode(key), s3Encode(value)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const canonical = [
    request.method,
    request.url.pathname,
    query,
    names.map((name) => `${name}:${headers[name]}\n`).join(""),
    names.join(";"),
    payload,
  ].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, hex(canonical)].join("\n");
  const key = hmac(
    hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), region), "s3"),
    "aws4_request",
  );
  const signature = createHmac("sha256", key).update(toSign).digest("hex");
  const signed: Record<string, string> = {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
  return signed;
}

export interface S3R2Options {
  endpoint: string; // https://<account>.r2.cloudflarestorage.com
  bucket: string;
  credentials: S3Credentials;
  fetch?: Fetch;
  pacer?: RequestPacer;
  now?: () => Date;
}
/** The app never chooses a storage class, so Standard (the bucket default) is
 * recorded as "" (no explicit class): a restore then uses the target bucket's
 * default, and a local Miniflare target, which cannot store a class, matches.
 * Infrequent Access is kept exactly and fails a local restore closed. */
const STORAGE: Record<string, string> = { STANDARD: "", STANDARD_IA: "InfrequentAccess" };
function xmlValues(xml: string, tag: string) {
  return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((match) =>
    match[1]!
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
      .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
      .replace(/&amp;/g, "&"),
  );
}

/** The R2 binding subset the backup reads (`list`, `head`, ranged `get`) over S3.
 * S3 exposes no R2 object version, so `version` is the ETag: both change on
 * every overwrite. Upload time has second precision. Custom metadata keys come
 * back lower-cased; the app writes only lower-case keys. */
export function s3R2(options: S3R2Options) {
  const fetcher = options.fetch ?? ((input, init) => fetch(input, init));
  const pacer = options.pacer ?? new RequestPacer({ requests: 100_000, windowMs: 300_000 });
  const now = options.now ?? (() => new Date());
  async function request(
    method: "GET" | "HEAD",
    key: string | undefined,
    query: Record<string, string> = {},
    headers: Record<string, string> = {},
  ) {
    const url = new URL(
      `${options.endpoint.replace(/\/$/, "")}/${s3Encode(options.bucket)}${key === undefined ? "" : `/${s3Encode(key, true)}`}`,
    );
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    // R2 omits Content-Length from compressed HEAD responses for text objects.
    const signed = signS3(
      { method, url, headers: { "accept-encoding": "identity", ...headers } },
      options.credentials,
      now(),
    );
    const { host: _, ...sent } = signed;
    return pacer.send(fetcher, url.toString(), { method, headers: sent });
  }
  function objectOf(key: string, response: Response) {
    const header = (name: string) => response.headers.get(name) ?? undefined;
    const etag = (header("etag") ?? "").replace(/^"|"$/g, "");
    const size = Number(
      response.status === 206
        ? (header("content-range") ?? "").split("/")[1]
        : header("content-length"),
    );
    const modified = Date.parse(header("last-modified") ?? "");
    if (!etag || !Number.isSafeInteger(size) || !Number.isFinite(modified))
      fail("hosted_r2_metadata_invalid");
    const custom: Record<string, string> = {};
    for (const [name, value] of response.headers)
      if (name.startsWith("x-amz-meta-")) custom[name.slice("x-amz-meta-".length)] = value;
    const expires = header("expires");
    const httpMetadata = Object.fromEntries(
      Object.entries({
        contentType: header("content-type"),
        contentLanguage: header("content-language"),
        contentDisposition: header("content-disposition"),
        contentEncoding: header("content-encoding"),
        cacheControl: header("cache-control"),
        cacheExpiry:
          expires && Number.isFinite(Date.parse(expires)) ? new Date(expires) : undefined,
      }).filter(([, value]) => value !== undefined),
    );
    const storage = header("x-amz-storage-class") ?? "STANDARD";
    if (!(storage in STORAGE)) fail("hosted_r2_metadata_invalid");
    return {
      key,
      size,
      etag,
      httpEtag: `"${etag}"`,
      version: etag,
      uploaded: new Date(modified),
      httpMetadata,
      customMetadata: custom,
      storageClass: STORAGE[storage],
      checksums: {},
    };
  }
  async function head(key: string) {
    const response = await request("HEAD", key);
    if (response.status === 404) return null;
    if (!response.ok) fail(`hosted_r2_status_${response.status}`);
    return objectOf(key, response);
  }
  const bucket = {
    head,
    async get(
      key: string,
      getOptions?: {
        range?: { offset: number; length: number };
        onlyIf?: { etagMatches?: string };
      },
    ) {
      const headers: Record<string, string> = {};
      const range = getOptions?.range;
      if (range) {
        if (range.length < 1) fail("hosted_r2_range_invalid");
        headers.range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
      }
      if (getOptions?.onlyIf?.etagMatches)
        headers["if-match"] = `"${getOptions.onlyIf.etagMatches}"`;
      const response = await request("GET", key, {}, headers);
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      // A failed precondition answers metadata only, as the binding does.
      if (response.status === 412) {
        await response.body?.cancel().catch(() => {});
        return head(key);
      }
      if (!response.ok) fail(`hosted_r2_status_${response.status}`);
      const object = objectOf(key, response);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { ...object, arrayBuffer: async () => bytes.buffer };
    },
    async list(listOptions?: { limit?: number; cursor?: string; startAfter?: string }) {
      const query: Record<string, string> = {
        "list-type": "2",
        "max-keys": String(Math.min(listOptions?.limit ?? 1000, 1000)),
      };
      if (listOptions?.cursor) query["continuation-token"] = listOptions.cursor;
      if (listOptions?.startAfter) query["start-after"] = listOptions.startAfter;
      const response = await request("GET", undefined, query);
      if (!response.ok) fail(`hosted_r2_status_${response.status}`);
      const xml = await response.text();
      const keys = xmlValues(xml, "Key");
      // ListObjectsV2 omits HTTP and custom metadata; HEAD each object.
      const objects = [];
      for (const key of keys) {
        const object = await head(key);
        if (!object) fail("source_changed");
        objects.push(object);
      }
      const truncated = xmlValues(xml, "IsTruncated")[0] === "true";
      const cursor = xmlValues(xml, "NextContinuationToken")[0];
      if (truncated && !cursor) fail("hosted_r2_list_invalid");
      return { objects, truncated, cursor: truncated ? cursor : undefined, delimitedPrefixes: [] };
    },
    put: async () => fail("hosted_write_refused"),
    delete: async () => fail("hosted_write_refused"),
    createMultipartUpload: async () => fail("hosted_write_refused"),
    resumeMultipartUpload: () => fail("hosted_write_refused"),
  };
  return { bucket: bucket as unknown as R2Bucket, pacer };
}
