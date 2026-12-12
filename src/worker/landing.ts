import type { Hono } from "hono";
import type { AppEnv } from "./env.ts";

/**
 * The `/*` block of public/_headers, which the asset server applies to every
 * document it serves. The landing page passes through the Worker, so it sets
 * them itself (test/worker/landing.test.ts keeps the two in step).
 */
export const DOCUMENT_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-src 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

/**
 * "/" serves the prerendered landing page. The build writes it to landing.html
 * because index.html is the empty app shell that every other path, including
 * /app, falls back to (docs/frontend.md#prerendering). A build without the
 * landing page, such as the development server, gets the shell instead.
 */
export function landingRoutes(app: Hono<AppEnv>) {
  app.on(["GET", "HEAD"], "/", async (c) => {
    const assets = c.env.ASSETS;
    if (!assets) return c.notFound();
    const request = c.req.raw;
    const init = { method: request.method, headers: request.headers };
    let page = await assets.fetch(new URL("/landing", request.url), init);
    if (page.status === 404) page = await assets.fetch(new URL("/", request.url), init);
    const response = new Response(page.body, page);
    for (const [name, value] of Object.entries(DOCUMENT_HEADERS)) response.headers.set(name, value);
    return response;
  });
}
