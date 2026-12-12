import type { ErrorHandler, MiddlewareHandler, NotFoundHandler } from "hono";
import { DrizzleQueryError } from "drizzle-orm";
import { AccountProtectionError } from "../account-security-error.ts";
import { HTTPException } from "hono/http-exception";
import type { ApiErrorBody } from "../../core/api/endpoint.ts";
import type { AppEnv } from "../env.ts";
import { createLogger, type LogFields, type Logger } from "./log.ts";
import { jwksLibraryFailure } from "../signing-keys.ts";

/**
 * Gives each request an ID, a logger carrying it, and a wide event: handlers
 * call `c.var.event.set({...})` and one `http.request` record is emitted at the
 * end with route, status, duration and everything they added.
 */
export function requestContext(options: { log?: Logger } = {}): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const requestId = c.req.header("cf-ray") ?? crypto.randomUUID();
    const base = options.log ?? createLogger();
    const log = base.child({ requestId, env: c.env.APP_ENV });
    const fields: LogFields = {};
    c.set("requestId", requestId);
    c.set("log", log);
    c.set("event", { set: (more) => Object.assign(fields, more) });

    const started = Date.now();
    try {
      await next();
    } finally {
      const status = c.res.status;
      c.header("X-Request-Id", requestId);
      // Routes are logged as their pattern, never the raw path, which keeps
      // IDs and tokens in paths out of the logs. notFoundHandler marks misses.
      const record = {
        method: c.req.method,
        route: c.req.routePath,
        status,
        durationMs: Date.now() - started,
        userId: c.var.session?.user.id,
        ...fields,
      };
      // Exceptions are logged at `error` by `errorHandler`; Workers Issues also
      // picks up 5xx responses on its own, so `warn` avoids double-counting.
      if (status >= 500) log.warn("http.request", record);
      else log.info("http.request", record);
    }
  };
}

export function errorBody(
  code: string,
  message: string,
  requestId?: string,
  issues?: ApiErrorBody["error"]["issues"],
): ApiErrorBody {
  return { error: { code, message, ...(issues ? { issues } : {}) }, requestId };
}

const STATUS_CODES: Record<number, string> = {
  400: "bad_request",
  401: "unauthorized",
  402: "payment_required",
  403: "forbidden",
  404: "not_found",
  405: "method_not_allowed",
  409: "conflict",
  413: "payload_too_large",
  415: "unsupported_media_type",
  422: "unprocessable",
  429: "rate_limited",
  502: "upstream_unavailable",
  503: "unavailable",
};

/** Drizzle wraps controlled guard refusals. Only its actual query wrappers are
 * transparent; arbitrary causes and name-shaped objects are not authority. */
function accountProtectionFailure(error: unknown): AccountProtectionError | null {
  const seen = new Set<DrizzleQueryError>();
  let current = error;
  for (let depth = 0; depth <= 8; depth++) {
    if (current instanceof AccountProtectionError) return current;
    if (!(current instanceof DrizzleQueryError) || seen.has(current)) return null;
    seen.add(current);
    current = current.cause;
  }
  return null;
}

/** A stackless stand-in: an Error serializes with its class name intact. */
function queryFailure() {
  const failure = new Error("Database query failed.");
  failure.name = "DrizzleQueryError";
  delete failure.stack;
  return failure;
}

export const errorHandler: ErrorHandler<AppEnv> = (error, c) => {
  const requestId = c.var.requestId;
  const protection = accountProtectionFailure(error);
  if (protection)
    return c.json(errorBody(protection.code, protection.message, requestId), protection.status);
  // Explicit 502/503 messages describe controlled upstream/unconfigured states.
  if (
    error instanceof HTTPException &&
    (error.status < 500 || error.status === 502 || error.status === 503)
  ) {
    const code = STATUS_CODES[error.status] ?? "client_error";
    return c.json(errorBody(code, error.message || code, requestId), error.status);
  }
  // Workers Issues groups `error`-level logs; the stack is redacted, not dropped.
  const jwks = error instanceof Error ? jwksLibraryFailure(error.message) : undefined;
  const reported =
    jwks && error instanceof Error
      ? Object.assign(new Error(jwks.reason), { name: "JwksError", stack: error.stack })
      : error instanceof DrizzleQueryError
        ? queryFailure()
        : error;
  (c.var.log ?? createLogger()).error("http.unhandled_error", {
    route: c.req.routePath,
    method: c.req.method,
    ...(jwks
      ? {
          job: "auth.jwks",
          reason: jwks.reason,
          ...(jwks.httpStatus ? { httpStatus: jwks.httpStatus } : {}),
        }
      : {}),
    // Query wrappers contain SQL and bindings, and may carry cyclic causes.
    // Unknown database failures remain operator errors without exporting rows.
    error: reported,
  });
  return c.json(errorBody("internal_error", "Something went wrong.", requestId), 500);
};

export const notFoundHandler: NotFoundHandler<AppEnv> = (c) => {
  c.var.event?.set({ route: "unmatched" });
  return c.json(errorBody("not_found", "Not found.", c.var.requestId), 404);
};
