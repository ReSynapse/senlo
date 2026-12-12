import { APIError, createAuthEndpoint } from "better-auth/api";
import { z } from "zod";
import { eq } from "drizzle-orm";
import type { AppBindings } from "./env.ts";
import type { Database } from "./db/client.ts";
import { oauthClient } from "./db/schema/index.ts";
import { assertLiveService } from "./recovery-mode.ts";

/** The SQLite auth adapter may add a JSON string layer (see oauth-scopes.ts).
 * Malformed lists match no return address. */
function redirectUris(value: unknown): string[] {
  if (typeof value === "string")
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** Native clients such as Claude Code register `http://localhost/callback` and return on a
 * port chosen per session (RFC 8252 section 7.3). Like the provider, only the port of an
 * http loopback address may differ; every other character must match. */
function loopbackWithoutPort(uri: string) {
  try {
    const url = new URL(uri);
    if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname)) return null;
    if (uri.includes("#") || url.username || url.password) return null;
    url.port = "";
    return url.href;
  } catch {
    return null;
  }
}
function registeredRedirect(uris: string[], requested: string) {
  if (uris.includes(requested)) return requested;
  const bare = loopbackWithoutPort(requested);
  return bare && uris.some((uri) => loopbackWithoutPort(uri) === bare) ? requested : null;
}

/** Anyone may register a DCR client and pick its name, so the consent page shows
 * where approval returns, taken from the registered client for this signed request. */
export function consentDetailsPlugin(db: Database) {
  return {
    id: "consent-details" as const,
    endpoints: {
      oauthConsentDetails: createAuthEndpoint(
        "/oauth2/consent-details",
        { method: "POST", body: z.object({ oauth_query: z.string().min(1).max(8192) }) },
        async (ctx) => {
          // The OAuth provider's before-hook verifies `sig`/`exp` of any body
          // `oauth_query` and refuses tampered or expired requests before this runs.
          const query = new URLSearchParams(ctx.body.oauth_query);
          const clientId = query.get("client_id");
          if (!clientId) throw new APIError("BAD_REQUEST", { message: "Missing client." });
          const [client] = await db
            .select({
              clientId: oauthClient.clientId,
              name: oauthClient.name,
              redirectUris: oauthClient.redirectUris,
              discovery: oauthClient.clientDiscoveryId,
              disabled: oauthClient.disabled,
            })
            .from(oauthClient)
            .where(eq(oauthClient.clientId, clientId))
            .limit(1);
          if (!client || client.disabled)
            throw new APIError("NOT_FOUND", { message: "This client is not registered." });
          const uris = redirectUris(client.redirectUris);
          const requested = query.get("redirect_uri") ?? (uris.length === 1 ? uris[0] : null);
          if (!requested || !registeredRedirect(uris, requested))
            throw new APIError("BAD_REQUEST", {
              message: "This return address is not registered.",
            });
          let host: string;
          try {
            const url = new URL(requested);
            host = url.host || `${url.protocol}${url.pathname}`;
          } catch {
            throw new APIError("BAD_REQUEST", {
              message: "This return address is not registered.",
            });
          }
          return ctx.json({
            client_id: client.clientId,
            client_name: client.name,
            redirect_host: host,
            // Any local program can listen on a loopback port, so consent says so.
            redirect_local: loopbackWithoutPort(requested) !== null,
            // CIMD clients are identified by an HTTPS metadata URL; DCR names are self-reported.
            registration: client.discovery ? "metadata" : "dynamic",
            scopes: [...new Set((query.get("scope") ?? "").split(" ").filter(Boolean))],
          });
        },
      ),
    },
  };
}

export const UNUSED_CLIENT_AGE_MS = 24 * 60 * 60_000;
export const UNUSED_CLIENT_SWEEP_LIMIT = 256;

/** Unauthenticated DCR lets anyone create clients. Remove self-registered ones
 * that never received consent or tokens within a day of their last change. */
export async function sweepUnusedOAuthClients(env: AppBindings, now = Date.now()) {
  assertLiveService(env);
  const result = await env.DB.prepare(
    `DELETE FROM oauth_client WHERE id IN (
       SELECT c.id FROM oauth_client c
       WHERE c.client_discovery_id IS NULL AND c.created_at<? AND coalesce(c.updated_at,c.created_at)<?
         AND NOT EXISTS(SELECT 1 FROM oauth_consent WHERE client_id=c.client_id)
         AND NOT EXISTS(SELECT 1 FROM oauth_access_token WHERE client_id=c.client_id)
         AND NOT EXISTS(SELECT 1 FROM oauth_refresh_token WHERE client_id=c.client_id)
       ORDER BY c.created_at LIMIT ?) RETURNING id`,
  )
    .bind(now - UNUSED_CLIENT_AGE_MS, now - UNUSED_CLIENT_AGE_MS, UNUSED_CLIENT_SWEEP_LIMIT)
    .all();
  // meta.changes would also count rows removed by ON DELETE CASCADE.
  return { deletedClients: result.results.length };
}
