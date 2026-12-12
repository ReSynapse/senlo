import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

// Contracts for the pinned Better Auth provider's existing endpoints.
export const oauthClientSchema = z.object({
  client_id: z.string().min(1),
  client_name: z.string().nullish(),
  client_uri: z.string().nullish(),
});
const redirect = z.object({ redirect: z.literal(true), url: z.string().min(1) });
export const publicOAuthClient = defineEndpoint({
  method: "GET",
  path: "/api/auth/oauth2/public-client",
  query: z.object({ client_id: z.string().min(1) }),
  response: oauthClientSchema,
});
/** What the signed consent request asks for, resolved against the registered client. */
export const oauthConsentDetailsSchema = z.object({
  client_id: z.string().min(1),
  client_name: z.string().nullish(),
  /** Host of the registered redirect URI this request returns to. */
  redirect_host: z.string().min(1),
  /** The redirect is an http loopback address: an app on this computer. */
  redirect_local: z.boolean().default(false),
  /** `dynamic`: self-registered, name unverified. `metadata`: identified by its CIMD URL. */
  registration: z.enum(["dynamic", "metadata"]),
  scopes: z.array(z.string()),
});
export const oauthConsentDetails = defineEndpoint({
  method: "POST",
  path: "/api/auth/oauth2/consent-details",
  body: z.object({ oauth_query: z.string().min(1) }),
  response: oauthConsentDetailsSchema,
});
export const consentOAuth = defineEndpoint({
  method: "POST",
  path: "/api/auth/oauth2/consent",
  body: z.object({ accept: z.boolean(), oauth_query: z.string().min(1) }),
  response: redirect,
});
export const continueOAuth = defineEndpoint({
  method: "POST",
  path: "/api/auth/oauth2/continue",
  body: z.object({
    selected: z.boolean().optional(),
    created: z.boolean().optional(),
    oauth_query: z.string().min(1),
  }),
  response: redirect,
});
