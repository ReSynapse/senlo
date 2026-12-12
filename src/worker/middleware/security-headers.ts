import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../env.ts";

/** Worker responses are data, never documents to frame or sniff. A route's own value wins. */
const workerHeaders = {
  "Content-Security-Policy":
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};
/** HTTPS only, a year, every subdomain; no `preload` (the preload list is hard to leave). */
export const HSTS = "max-age=31536000; includeSubDomains";
export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  for (const [name, value] of Object.entries(workerHeaders))
    if (!c.res.headers.has(name)) c.header(name, value);
  // Browsers ignore HSTS over plain http; local development stays untouched.
  if (new URL(c.req.url).protocol === "https:") c.header("Strict-Transport-Security", HSTS);
};
