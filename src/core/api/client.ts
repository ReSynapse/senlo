import type { z } from "zod";
import { apiErrorSchema, buildPath, type Endpoint } from "./endpoint.ts";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly issues: { path: string; message: string }[] = [],
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiClientOptions {
  /** Origin of the API. Empty string means same-origin (the web app). */
  baseUrl: string;
  fetch?: typeof fetch;
  /**
   * Extra headers per request. React Native has no browser cookie jar, so the
   * Expo app passes the Better Auth session cookie here; see docs/guides/react-native.md.
   */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Called on any 401, so the session model can drop a session the server rejected. */
  onUnauthorized?: (context?: unknown) => void;
  /** Captured when a request starts, so a late 401 cannot expire a newer session. */
  unauthorizedContext?: () => unknown;
  /** Browser-only: send cookies cross-origin. Ignored by React Native. */
  credentials?: "include" | "same-origin" | "omit";
}

type EmptyObject = Record<string, never>;
type Slot<K extends string, T> = T extends EmptyObject
  ? { [P in K]?: undefined }
  : keyof T extends never
    ? { [P in K]?: undefined }
    : { [P in K]: T };

export type CallInput<E extends Endpoint> = Slot<"params", z.input<E["params"]>> &
  Slot<"query", z.input<E["query"]>> &
  Slot<"body", z.input<E["body"]>> & {
    signal?: AbortSignal;
    /** Per-action authority; never stored in the shared client defaults. */
    headers?: Record<string, string>;
    /** Captured context authority; false or failure permanently cancels this call. */
    isCurrent?(): boolean;
  };

export type CallArgs<E extends Endpoint> =
  CallInput<E> extends { params?: undefined; query?: undefined; body?: undefined }
    ? [input?: CallInput<E>]
    : [input: CallInput<E>];

export interface ApiClient {
  call<E extends Endpoint>(endpoint: E, ...args: CallArgs<E>): Promise<z.output<E["response"]>>;
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  return {
    async call<E extends Endpoint>(
      endpoint: E,
      ...args: CallArgs<E>
    ): Promise<z.output<E["response"]>> {
      const input = (args[0] ?? {}) as {
        params?: Record<string, unknown>;
        query?: Record<string, unknown>;
        body?: unknown;
        signal?: AbortSignal;
        headers?: Record<string, string>;
        isCurrent?(): boolean;
      };
      const signal = input.signal,
        isCurrent = input.isCurrent;
      let stopped = false;
      const checkCancellation = () => {
        if (signal?.aborted) stopped = true;
        if (!stopped && isCurrent) {
          try {
            stopped = isCurrent() === false;
          } catch {
            stopped = true;
          }
        }
        if (stopped) throw Object.assign(new Error("Request cancelled."), { name: "AbortError" });
      };
      checkCancellation();
      const unauthorizedContext = options.unauthorizedContext?.();
      let url = options.baseUrl + buildPath(endpoint.path, input.params ?? {});
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(input.query ?? {})) {
        if (value !== undefined && value !== null) query.set(key, String(value));
      }
      if (query.size > 0) url += `?${query}`;

      checkCancellation();
      const headers: Record<string, string> = {
        Accept: "application/json",
        ...(await options.headers?.()),
        ...input.headers,
      };
      // Native cookie lookup is asynchronous. A cancelled context must not
      // start a request using credentials resolved after the account changed.
      checkCancellation();
      const hasBody = endpoint.method !== "GET" && endpoint.method !== "DELETE";
      if (hasBody)
        headers["Content-Type"] =
          endpoint.requestEncoding === "bytes" ? "application/octet-stream" : "application/json";
      if (endpoint.responseEncoding === "bytes") headers.Accept = "application/octet-stream";
      // The Expo reader renders the mail HTML document itself; browsers frame its URL.
      if (endpoint.responseEncoding === "document") headers.Accept = "text/html";

      let response: Response;
      try {
        response = await doFetch(url, {
          method: endpoint.method,
          headers,
          body: hasBody
            ? endpoint.requestEncoding === "bytes"
              ? new Uint8Array(input.body as Uint8Array)
              : JSON.stringify(input.body ?? {})
            : undefined,
          // Spread: Workers' RequestInit type has no `credentials` field.
          ...(options.credentials ? { credentials: options.credentials } : {}),
          signal,
        });
      } catch (error) {
        checkCancellation();
        if (error instanceof ApiError) throw error;
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new ApiError(0, "network_error", "Could not reach the server.");
      }

      const payload: unknown =
        response.ok && endpoint.responseEncoding === "bytes"
          ? new Uint8Array(await response.arrayBuffer())
          : response.ok && endpoint.responseEncoding === "document"
            ? await response.text()
            : await response.json().catch(() => null);
      checkCancellation();
      if (!response.ok) {
        if (response.status === 401 && !signal?.aborted)
          options.onUnauthorized?.(unauthorizedContext);
        const parsed = apiErrorSchema.safeParse(payload);
        if (parsed.success) {
          const { error, requestId } = parsed.data;
          throw new ApiError(response.status, error.code, error.message, error.issues, requestId);
        }
        throw new ApiError(response.status, "http_error", `Request failed (${response.status}).`);
      }
      const parsed = endpoint.response.safeParse(payload);
      if (!parsed.success) {
        // The server and this client disagree on the contract, e.g. an old
        // mobile build talking to a newer API. Surface it instead of guessing.
        throw new ApiError(response.status, "contract_mismatch", "Unexpected server response.");
      }
      return parsed.data as z.output<E["response"]>;
    },
  };
}

/** A user-facing message for any error a model catches. */
export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  return "Something went wrong. Try again.";
}

/**
 * Runs `run` with a signal that also aborts after `ms`. A request started as
 * the device slept or the network changed can otherwise hang without ever
 * settling, and a read that never settles blocks every later refresh. Past
 * the deadline the call fails as `network_error`; an outer abort stays an abort.
 */
export async function withDeadline<T>(
  outer: AbortSignal | undefined,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController(),
    abort = () => controller.abort();
  let expired = false;
  if (outer?.aborted) abort();
  outer?.addEventListener("abort", abort);
  const timer = setTimeout(() => {
    expired = true;
    abort();
  }, ms);
  try {
    return await run(controller.signal);
  } catch (caught) {
    if (expired && !outer?.aborted)
      throw new ApiError(0, "network_error", "Could not reach the server.");
    throw caught;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", abort);
  }
}
