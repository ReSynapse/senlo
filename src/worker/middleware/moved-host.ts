import type { Hono, MiddlewareHandler } from "hono";
import type { AppEnv } from "../env.ts";
import { relatedOrigins } from "../webauthn.ts";

export const WEBAUTHN_WELL_KNOWN = "/.well-known/webauthn";

/** The passkey site's related-origins document is the one path a former host
 * still serves itself: browsers read it there, without following redirects. */
function servesRelatedOrigins(
  method: string,
  requestUrl: string,
  env: Parameters<typeof relatedOrigins>[0],
) {
  if (method !== "GET" && method !== "HEAD") return false;
  const url = new URL(requestUrl);
  return url.pathname === WEBAUTHN_WELL_KNOWN && relatedOrigins(env)?.site === url.hostname;
}

/**
 * The address on `APP_URL` for a request that reached one of the environment's
 * former hosts (`REDIRECT_HOSTS`, comma-separated), or null when the request
 * should be served here. Path and query are kept; nothing else is read from the
 * request (ADR 0258).
 */
export function movedTo(
  requestUrl: string,
  env: { APP_URL?: string; REDIRECT_HOSTS?: string },
): string | null {
  if (!env.APP_URL || !env.REDIRECT_HOSTS) return null;
  const hosts = env.REDIRECT_HOSTS.split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean);
  const request = new URL(requestUrl);
  const app = new URL(env.APP_URL);
  if (request.hostname === app.hostname || !hosts.includes(request.hostname)) return null;
  return `${app.origin}${request.pathname}${request.search}`;
}

/**
 * Sends every request on a former host to the same path on `APP_URL`. 308 keeps
 * the method and body for API and OAuth clients. `no-store` keeps browsers from
 * pinning the move, so a Worker rollback can serve the old host again.
 */
export const movedHost: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (servesRelatedOrigins(c.req.method, c.req.url, c.env)) return next();
  const target = movedTo(c.req.url, c.env);
  if (!target) return next();
  c.header("Cache-Control", "no-store");
  return c.redirect(target, 308);
};

/**
 * WebAuthn related origins: the passkey site (`PASSKEY_RP_ID`) lists `APP_URL`,
 * so keys made on the former host keep working from the new one (ADR 0258).
 * Answered on that site only, before recovery checks: it reads no data.
 */
export function relatedOriginRoutes(app: Hono<AppEnv>) {
  app.on(["GET", "HEAD"], WEBAUTHN_WELL_KNOWN, (c, next) => {
    if (!servesRelatedOrigins(c.req.method, c.req.url, c.env)) return next();
    const document = relatedOrigins(c.env)!;
    c.header("Cache-Control", "public, max-age=300");
    return c.json({ origins: document.origins });
  });
}
