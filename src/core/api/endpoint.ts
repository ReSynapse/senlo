import { z } from "zod";

// An endpoint is the contract both sides import: the Worker registers it with
// `handle()` and validates input and output against it; clients call it with
// `ApiClient.call()` and validate the response. Keep this file free of DOM,
// Worker, and UI framework imports so a React Native app can share it.

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface Endpoint<
  TParams extends z.ZodType = z.ZodType,
  TQuery extends z.ZodType = z.ZodType,
  TBody extends z.ZodType = z.ZodType,
  TResponse extends z.ZodType = z.ZodType,
> {
  method: HttpMethod;
  path: string;
  params: TParams;
  query: TQuery;
  body: TBody;
  response: TResponse;
  /** Success status the server responds with. */
  status: 200 | 201 | 202;
  /** Optional server-enforced bound on actual request bytes. */
  maxRequestBytes?: number;
  /** Binary transfer avoids base64 inflation for original mail archives.
   * "document" serves a string as a framed HTML page; browsers load it, not ApiClient. */
  requestEncoding?: "json" | "bytes";
  responseEncoding?: "json" | "bytes" | "document";
}

// Unknown keys are stripped, so cache-busting query params do not fail validation.
const none = z.object({});
type None = typeof none;

export function defineEndpoint<
  TParams extends z.ZodType = None,
  TQuery extends z.ZodType = None,
  TBody extends z.ZodType = None,
  TResponse extends z.ZodType = z.ZodType,
>(definition: {
  method: HttpMethod;
  path: string;
  params?: TParams;
  query?: TQuery;
  body?: TBody;
  response: TResponse;
  status?: 200 | 201 | 202;
  maxRequestBytes?: number;
  requestEncoding?: "json" | "bytes";
  responseEncoding?: "json" | "bytes" | "document";
}): Endpoint<TParams, TQuery, TBody, TResponse> {
  return {
    maxRequestBytes: definition.maxRequestBytes,
    requestEncoding: definition.requestEncoding,
    responseEncoding: definition.responseEncoding,
    method: definition.method,
    path: definition.path,
    params: (definition.params ?? none) as TParams,
    query: (definition.query ?? none) as TQuery,
    body: (definition.body ?? none) as TBody,
    response: definition.response,
    status: definition.status ?? 200,
  };
}

export type EndpointInput<E extends Endpoint> = {
  params: z.input<E["params"]>;
  query: z.input<E["query"]>;
  body: z.input<E["body"]>;
};

export type EndpointResponse<E extends Endpoint> = z.output<E["response"]>;

/** Error body every non-2xx API response uses. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    issues: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
  requestId: z.string().optional(),
});

export type ApiErrorBody = z.infer<typeof apiErrorSchema>;

export function buildPath(path: string, params: Record<string, unknown>): string {
  return path.replace(/:([A-Za-z0-9_]+)/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined || value === null || value === "") {
      throw new Error(`Missing path parameter "${name}" for ${path}`);
    }
    return encodeURIComponent(String(value));
  });
}
