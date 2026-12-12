import { assertLiveService } from "./recovery-mode.ts";
import { validNotionToken } from "./notion-credentials.ts";
import type { AppBindings } from "./env.ts";

export const NOTION_VERSION = "2026-03-11";
const ORIGIN = "https://api.notion.com/v1";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REQUEST_BYTES = 64 * 1024;
type Mode = Pick<AppBindings, "SERVICE_MODE" | "securityDispatch">;
export type NotionFetcher = (url: string, init: RequestInit) => Promise<Response>;
export type NotionProviderReason =
  | "provider_refused"
  | "provider_auth"
  | "provider_rate_limit"
  | "provider_unavailable"
  | "timeout"
  | "ambiguous_receipt"
  | "destination_changed";
/** Only a validated documented refusal proves a write was not accepted. */
export class NotionProviderError extends Error {
  constructor(
    readonly reason: NotionProviderReason,
    readonly definite: boolean,
    /** Observed response IDs require inspection; they do not prove acceptance. */
    readonly observedPageIds: readonly string[] = [],
  ) {
    super("The Notion request could not be confirmed.");
  }
}
function invalid(): never {
  throw new NotionProviderError("destination_changed", true);
}
function ambiguous(): never {
  throw new NotionProviderError("ambiguous_receipt", false);
}
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // The request/read has already started. Its rejection still needs a handler
    // when cancellation wins before this helper can attach the normal observer.
    void promise.catch(() => {});
    return Promise.reject(new Error("Notion request interrupted."));
  }
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new Error("Notion request interrupted."));
    signal.addEventListener("abort", aborted, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

export interface NotionHttpOptions {
  fetcher?: NotionFetcher;
  timeoutMs?: number;
}
/** Shared fixed-origin bounded JSON transport. No refresh or retry is implicit. */
export function createNotionHttp(env: Mode, options: NotionHttpOptions = {}) {
  assertLiveService(env);
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) return invalid();
  return async function request(
    path: string,
    authorization: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; value: unknown }> {
    assertLiveService(env);
    const url = new URL(`${ORIGIN}${path}`);
    if (
      !path.startsWith("/") ||
      url.origin !== "https://api.notion.com" ||
      !url.pathname.startsWith("/v1/") ||
      url.username ||
      url.password ||
      url.hash
    )
      return invalid();
    if (
      !(authorization.startsWith("Bearer ") && validNotionToken(authorization.slice(7))) &&
      !(authorization.length <= 12000 && /^Basic [A-Za-z0-9+/]+={0,2}$/.test(authorization))
    )
      return invalid();
    signal?.throwIfAborted();
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    if (encoded !== undefined && new TextEncoder().encode(encoded).length > MAX_REQUEST_BYTES)
      return invalid();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(onAbort, timeoutMs);
    try {
      assertLiveService(env);
      await env.securityDispatch?.();
      const response = await raceAbort(
        fetcher(url.href, {
          method: encoded === undefined ? "GET" : "POST",
          redirect: "error",
          signal: controller.signal,
          headers: {
            Authorization: authorization,
            "Notion-Version": NOTION_VERSION,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          ...(encoded === undefined ? {} : { body: encoded }),
        }),
        controller.signal,
      );
      if (
        !response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase().endsWith("/json")
      ) {
        void response.body?.cancel().catch(() => {});
        return ambiguous();
      }
      const reader = response.body?.getReader();
      if (!reader) return ambiguous();
      let size = 0;
      const chunks: Uint8Array[] = [];
      try {
        for (;;) {
          const next = await raceAbort(reader.read(), controller.signal);
          if (next.done) break;
          size += next.value.byteLength;
          if (size > MAX_RESPONSE_BYTES) return ambiguous();
          chunks.push(next.value);
        }
      } finally {
        void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        return ambiguous();
      }
      assertLiveService(env);
      return { status: response.status, value: json };
    } catch (error) {
      assertLiveService(env);
      if (error instanceof NotionProviderError) throw error;
      throw new NotionProviderError(
        controller.signal.aborted ? "timeout" : "provider_unavailable",
        false,
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
}
