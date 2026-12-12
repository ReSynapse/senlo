import type { Context, Hono, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import type { Endpoint } from "../../core/api/endpoint.ts";
import type { AppEnv } from "../env.ts";
import { readBounded } from "../read-bounded.ts";
import { errorBody } from "../observability/middleware.ts";
import { StoredBytes } from "../file-download.ts";

export interface HandlerInput<E extends Endpoint> {
  params: z.output<E["params"]>;
  query: z.output<E["query"]>;
  body: z.output<E["body"]>;
}

/** A binary endpoint may also stream a stored file (`StoredBytes`). */
export type EndpointHandler<E extends Endpoint> = (
  c: Context<AppEnv>,
  input: HandlerInput<E>,
) => Promise<z.input<E["response"]> | StoredBytes> | z.input<E["response"]> | StoredBytes;

type FixedLength = new (length: number) => TransformStream<Uint8Array, Uint8Array>;
/** A streamed body with a known length keeps it on the wire in the Workers
 * runtime, which also fails the response if the byte count differs. */
function fixedLength(body: ReadableStream<Uint8Array>, length: string | undefined) {
  const Fixed = (globalThis as { FixedLengthStream?: FixedLength }).FixedLengthStream;
  return Fixed && length !== undefined ? body.pipeThrough(new Fixed(Number(length))) : body;
}

class ValidationError extends Error {
  constructor(readonly issues: { path: string; message: string }[]) {
    super("Request validation failed.");
  }
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ValidationError(
    result.error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
  );
}

const BODYLESS = new Set(["GET", "DELETE"]);

/**
 * Registers a contract endpoint. Params, query and body are validated before
 * the handler runs (422 on failure), and the handler's result is parsed with
 * the response schema, which strips any field the contract does not list.
 */
export function handle<E extends Endpoint>(
  app: Hono<AppEnv>,
  endpoint: E,
  ...chain: [...MiddlewareHandler<AppEnv>[], EndpointHandler<E>]
) {
  const middleware = chain.slice(0, -1) as MiddlewareHandler<AppEnv>[];
  const handler = chain.at(-1) as EndpointHandler<E>;
  app.on(endpoint.method, [endpoint.path], ...middleware, async (c) => {
    let input: HandlerInput<E>;
    try {
      let rawBody: unknown = {};
      if (!BODYLESS.has(endpoint.method)) {
        if (endpoint.requestEncoding === "bytes") {
          if (
            c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() !==
            "application/octet-stream"
          )
            throw new HTTPException(415, { message: "Send the original message bytes." });
          if (endpoint.maxRequestBytes === undefined)
            throw new Error("Binary endpoints require a byte limit.");
          rawBody = await readBounded(
            c.req.raw.body,
            endpoint.maxRequestBytes,
            Number(c.req.header("content-length")),
          );
        } else {
          // Requiring JSON keeps cross-site HTML forms (no CORS preflight) from
          // reaching cookie-authenticated handlers.
          if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
            throw new HTTPException(415, { message: "Send a JSON body." });
          }
          const bounded =
            endpoint.maxRequestBytes === undefined
              ? null
              : await readBounded(c.req.raw.body, endpoint.maxRequestBytes);
          rawBody = await (
            bounded === null
              ? c.req.json()
              : Promise.resolve().then(
                  () => JSON.parse(new TextDecoder().decode(bounded)) as unknown,
                )
          ).catch(() => {
            throw new HTTPException(400, { message: "Malformed JSON body." });
          });
        }
      }
      input = {
        params: parse(endpoint.params, c.req.param()) as HandlerInput<E>["params"],
        query: parse(endpoint.query, c.req.query()) as HandlerInput<E>["query"],
        body: parse(endpoint.body, rawBody) as HandlerInput<E>["body"],
      };
    } catch (error) {
      if (error instanceof ValidationError) {
        c.var.event.set({ validationFailed: error.issues.map((issue) => issue.path) });
        return c.json(
          errorBody("invalid_request", error.message, c.var.requestId, error.issues),
          422,
        );
      }
      throw error;
    }
    const result = await handler(c, input);
    if (result instanceof StoredBytes) {
      // Streaming bypasses the response schema, so only binary endpoints may.
      if (endpoint.responseEncoding !== "bytes") throw new Error("Only binary responses stream.");
      for (const [name, value] of Object.entries(result.headers)) c.header(name, value);
      c.header("Content-Type", "application/octet-stream");
      c.header("X-Content-Type-Options", "nosniff");
      if (!result.body) return c.body(null, result.status === 416 ? 416 : 304);
      return c.body(
        fixedLength(result.body, result.headers["Content-Length"]) as ReadableStream<
          Uint8Array<ArrayBuffer>
        >,
        result.status === 206 ? 206 : endpoint.status,
      );
    }
    if (endpoint.responseEncoding === "bytes") {
      const bytes = endpoint.response.parse(result);
      if (!(bytes instanceof Uint8Array)) throw new Error("Binary responses require bytes.");
      c.header("Content-Type", "application/octet-stream");
      c.header("X-Content-Type-Options", "nosniff");
      return c.body(new Uint8Array(bytes), endpoint.status);
    }
    if (endpoint.responseEncoding === "document") {
      // The route sets the document's own CSP; securityHeaders keeps a route's value.
      const html = endpoint.response.parse(result);
      if (typeof html !== "string") throw new Error("Document responses require HTML text.");
      c.header("Content-Type", "text/html; charset=utf-8");
      return c.body(html, endpoint.status);
    }
    return c.json(endpoint.response.parse(result), endpoint.status);
  });
}
