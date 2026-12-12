import { createLogger, type Logger } from "./observability/log.ts";
import { OutboundError, loggableTarget, outboundFetch, outboundReason } from "./outbound.ts";

/** How long a successful key set is reused. Matches Better Auth's own JWKS TTL. */
export const SIGNING_KEY_TTL_MS = 5 * 60 * 1000;
/** How long a failed read is remembered so a burst does not retry immediately. */
export const SIGNING_KEY_BACKOFF_MS = 30 * 1000;

interface KeySet {
  keys: readonly Record<string, unknown>[];
}
interface Slot {
  until: number;
  keys?: KeySet;
  error?: OutboundError;
}

const owners = new WeakMap<object, Slot>();
const urls = new Map<string, Slot>();

function isKeySet(value: unknown): value is KeySet {
  return (
    typeof value === "object" &&
    value !== null &&
    "keys" in value &&
    Array.isArray((value as KeySet).keys)
  );
}

/** Cache identity for an HTTP key set: origin and path, without query or userinfo. */
export function signingKeyCacheKey(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return "unparsed-url";
  }
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function remember(key: string, slot: Slot) {
  urls.delete(key);
  urls.set(key, slot);
  while (urls.size > 32) {
    const oldest = urls.keys().next().value;
    if (oldest === undefined) break;
    urls.delete(oldest);
  }
}

function readFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return "the signing-key read failed without a cause";
  const message = error.message.trim();
  if (!message || ["<none>", "unknown error", "undefined", "null"].includes(message.toLowerCase()))
    return "the signing-key read failed without a cause";
  // Drizzle puts row values after `params:`. Keep the class, not the text.
  if (/params:|\b(select|insert|update|delete)\b/i.test(message))
    return "the signing-key read failed";
  return message.length > 180 ? "the signing-key read failed" : message;
}

function failure(target: string, reason: string, cause?: unknown, httpStatus?: number) {
  return new OutboundError("auth.jwks", target, reason, { cause, httpStatus });
}

function logFailure(log: Logger | undefined, error: OutboundError) {
  log?.error("auth.jwks_unavailable", {
    job: "auth.jwks",
    target: error.target,
    reason: error.reason,
    ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
  });
}

/**
 * Reads signing keys, caches a success, and remembers a failure for
 * {@link SIGNING_KEY_BACKOFF_MS}. The failure log is emitted once per attempt,
 * not once per caller during the backoff. `CF_ACCOUNT_ID` and
 * `SSO_TRUSTED_ORIGINS` are not inputs: the registrar account id only enables
 * domain purchase, and trusted origins only add redirect allowlist entries.
 */
export async function loadSigningKeys(
  owner: object,
  read: () => Promise<unknown>,
  log?: Logger,
  now = Date.now(),
): Promise<KeySet> {
  const cached = owners.get(owner);
  if (cached && cached.until > now) {
    if (cached.keys) return cached.keys;
    if (cached.error) throw cached.error;
  }
  try {
    const value = await read();
    if (!isKeySet(value)) throw failure("in-process", "the key set could not be read");
    if (value.keys.length === 0) throw failure("in-process", "the key set was empty");
    owners.set(owner, { until: now + SIGNING_KEY_TTL_MS, keys: value });
    return value;
  } catch (error) {
    const wrapped =
      error instanceof OutboundError
        ? error
        : failure("in-process", readFailureReason(error), error);
    owners.set(owner, { until: now + SIGNING_KEY_BACKOFF_MS, error: wrapped });
    logFailure(log, wrapped);
    throw wrapped;
  }
}

async function readHttpKeySet(
  url: string,
  options: { fetch?: typeof fetch; timeoutMs?: number },
): Promise<unknown> {
  const target = loggableTarget(url);
  let response: Response;
  try {
    response = await outboundFetch("auth.jwks", url, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      timeoutMs: options.timeoutMs,
      fetch: options.fetch,
    });
  } catch (error) {
    if (error instanceof OutboundError) throw error;
    throw failure(target, outboundReason(error), error);
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel();
    throw failure(target, "refused a redirect", undefined, response.status);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw failure(
      target,
      outboundReason(undefined, response.status, response.statusText),
      undefined,
      response.status,
    );
  }
  try {
    return (await response.json()) as unknown;
  } catch (error) {
    throw failure(target, "the response was not JSON", error, response.status);
  }
}

/**
 * Fetches a JWKS URL. A failure names the sanitized URL, the HTTP status when
 * there is one, and why (empty status text, `<none>`, and `Unknown error` do
 * not stand in for that). Repeated failures within the backoff window reuse
 * the first error instead of fetching again.
 */
export async function fetchJsonWebKeySet(
  url: string,
  options: { fetch?: typeof fetch; timeoutMs?: number; log?: Logger; now?: number } = {},
): Promise<KeySet> {
  const key = signingKeyCacheKey(url);
  const now = options.now ?? Date.now();
  const cached = urls.get(key);
  if (cached && cached.until > now) {
    if (cached.keys) return cached.keys;
    if (cached.error) throw cached.error;
  }
  try {
    const value = await readHttpKeySet(url, options);
    if (!isKeySet(value)) throw failure(loggableTarget(url), "the key set could not be read");
    if (value.keys.length === 0) throw failure(loggableTarget(url), "the key set was empty");
    remember(key, { until: now + SIGNING_KEY_TTL_MS, keys: value });
    return value;
  } catch (error) {
    const wrapped =
      error instanceof OutboundError
        ? error
        : failure(loggableTarget(url), readFailureReason(error), error);
    remember(key, { until: now + SIGNING_KEY_BACKOFF_MS, error: wrapped });
    logFailure(options.log, wrapped);
    throw wrapped;
  }
}

/** Drops cached HTTP key sets. In-process caches follow their owner object. */
export function resetSigningKeyUrlCache() {
  urls.clear();
}

const LIBRARY_OPAQUE = new Set(["", "<none>", "unknown error", "undefined", "null"]);

/**
 * Better Auth formats a failed JWKS fetch as `Jwks failed: ${message ?? statusText}`.
 * A Cloudflare subrequest that never completes leaves both empty, so the line is
 * `Jwks failed:` or `Jwks failed: <none>` and does not include the URL. Returns
 * a safe reason when `message` is that line.
 */
function requestUrl(input: RequestInfo | URL): string | undefined {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isJwksRequest(url: string) {
  try {
    const last = new URL(url).pathname.split("/").pop();
    return last === "jwks" || last === "jwks.json";
  } catch {
    return false;
  }
}

/**
 * Better Auth still fetches its own `/jwks` on some routes (RP-initiated logout).
 * That self-request is what produced `Jwks failed: <none>`. Handle those fetches
 * here so the log names the URL, the status, and the reason, and so a burst
 * reuses the backoff instead of fetching again. Other requests pass through.
 */
export function createJwksFetch(native: typeof fetch, log: Logger = createLogger()): typeof fetch {
  return async (input, init) => {
    const url = requestUrl(input);
    if (!url || !isJwksRequest(url)) return native(input, init);
    const keys = await fetchJsonWebKeySet(url, { fetch: native, log });
    return new Response(JSON.stringify(keys), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

function installJwksFetchGuard() {
  const native = globalThis.fetch?.bind(globalThis);
  const current = globalThis.fetch as (typeof fetch & { senloJwks?: boolean }) | undefined;
  if (!native || current?.senloJwks) return;
  const guarded = createJwksFetch(native) as typeof fetch & { senloJwks: boolean };
  guarded.senloJwks = true;
  globalThis.fetch = guarded;
}

installJwksFetchGuard();

export function jwksLibraryFailure(
  message: string,
): { reason: string; httpStatus?: number } | undefined {
  const match = /^Jwks failed:?\s*(.*)$/i.exec(message.trim());
  if (!match) return undefined;
  const detail = (match[1] ?? "").trim();
  if (!detail || LIBRARY_OPAQUE.has(detail.toLowerCase()))
    return { reason: "the JWKS request failed without a status text or network error" };
  const status = /^(\d{3})\b/.exec(detail);
  return {
    reason: detail.length > 180 ? "the JWKS request failed" : detail,
    ...(status ? { httpStatus: Number(status[1]) } : {}),
  };
}
