import { errorSummary, type LogFields, type Logger } from "./observability/log.ts";

/** Bound for a cron or auth subrequest that should fail closed instead of hanging. */
export const OUTBOUND_TIMEOUT_MS = 15_000;

const OPAQUE = new Set(["", "<none>", "unknown error", "undefined", "null"]);

function opaque(value: string) {
  return OPAQUE.has(value.trim().toLowerCase());
}

/**
 * A URL safe to put in a log: no userinfo, query, fragment, or long opaque
 * path segment (push subscription tokens and account ids live there).
 */
export function loggableTarget(input: string): string {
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
  url.pathname = url.pathname
    .split("/")
    .map((segment) => (segment.length > 24 ? ":id" : segment))
    .join("/");
  return url.toString();
}

/** Why an outbound call failed, without copying provider bodies or row values. */
export function outboundReason(error: unknown, status?: number, statusText?: string): string {
  if (typeof status === "number") {
    if (status === 0) return "no HTTP status (network error or opaque redirect)";
    const text = (statusText ?? "").trim();
    return text && !opaque(text) ? `HTTP ${status} ${text}` : `HTTP ${status} with no status text`;
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError")
      return "timed out before a response";
    if (opaque(error.message)) return "ended without an HTTP response (network error)";
  }
  return "ended without an HTTP response (network error)";
}

/** Fields for a cron or fetch failure. Opaque messages such as "Unknown error" become a reason. */
export function outboundFailureFields(error: unknown, target?: string): LogFields {
  const summary = errorSummary(error);
  if (error instanceof OutboundError) {
    return {
      ...summary,
      target: target ?? error.target,
      reason: error.reason,
      ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
    };
  }
  const message = error instanceof Error ? error.message.trim() : "";
  const timedOut =
    error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
  if (timedOut || !message || opaque(message)) {
    return { ...summary, ...(target ? { target } : {}), reason: outboundReason(error) };
  }
  return { ...summary, ...(target ? { target } : {}) };
}

export function logOutboundFailure(
  log: Logger,
  event: string,
  job: string,
  error: unknown,
  target?: string,
) {
  log.error(event, { job, ...outboundFailureFields(error, target) });
}

/** A failed outbound call whose message is safe to log and to surface. */
export class OutboundError extends Error {
  readonly httpStatus?: number;
  constructor(
    readonly job: string,
    readonly target: string,
    readonly reason: string,
    options: { cause?: unknown; httpStatus?: number } = {},
  ) {
    super(`${job} request to ${target} ${reason}.`);
    this.name = "OutboundError";
    this.httpStatus = options.httpStatus;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

function isTimeout(error: unknown) {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/**
 * `fetch` with a timeout. A network failure, including a runtime "Unknown error"
 * with no status, rejects as {@link OutboundError} naming the job and target.
 * HTTP error statuses are returned so the caller can read them.
 */
export async function outboundFetch(
  job: string,
  url: string,
  init: RequestInit & { timeoutMs?: number; fetch?: typeof fetch } = {},
): Promise<Response> {
  const timeoutMs = init.timeoutMs ?? OUTBOUND_TIMEOUT_MS;
  const doFetch = init.fetch ?? fetch;
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs));
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const { timeoutMs: _timeout, fetch: _fetch, ...rest } = init;
  const target = loggableTarget(url);
  try {
    return await doFetch(url, { ...rest, signal });
  } catch (error) {
    if (error instanceof OutboundError) throw error;
    throw new OutboundError(job, target, outboundReason(error), { cause: error });
  }
}

/**
 * Rejects when `work` is still pending after `timeoutMs`. A refusal with its own
 * message is rethrown unchanged. An empty or "Unknown error" rejection, and a
 * timeout, become an {@link OutboundError}. A late rejection after the timeout
 * is swallowed so it cannot surface as an unhandled "Unknown error".
 */
export async function outboundDeadline<T>(
  job: string,
  target: string,
  work: Promise<T>,
  timeoutMs = OUTBOUND_TIMEOUT_MS,
): Promise<T> {
  const signal = AbortSignal.timeout(Math.max(1, timeoutMs));
  const guarded = work.then(
    (value) => value,
    (error: unknown) => {
      if (error instanceof OutboundError || (!opaqueMessage(error) && !isTimeout(error)))
        throw error;
      throw new OutboundError(job, target, outboundReason(error), { cause: error });
    },
  );
  try {
    return await Promise.race([
      guarded,
      new Promise<never>((_resolve, reject) => {
        const fail = () =>
          reject(
            new OutboundError(job, target, "timed out before a response", { cause: signal.reason }),
          );
        if (signal.aborted) fail();
        else signal.addEventListener("abort", fail, { once: true });
      }),
    ]);
  } finally {
    void guarded.catch(() => {});
  }
}

function opaqueMessage(error: unknown) {
  return !(error instanceof Error) || opaque(error.message);
}
