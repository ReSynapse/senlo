import { createHash, randomBytes } from "node:crypto";
import { expect } from "@playwright/test";

export const oauthCallback = "https://client.example.test/callback";
/** A disposable public client, registered through the real local provider. */
export async function registerOAuthClient(baseUrl: string, name: string, scopes: string) {
  const registered = await fetch(baseUrl + "/api/auth/oauth2/register", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseUrl,
      "cf-connecting-ip": `198.18.${randomBytes(1)[0]}.${randomBytes(1)[0]}`,
    },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [oauthCallback],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: scopes,
    }),
  });
  expect(registered.status).toBe(201);
  const client = (await registered.json()) as { client_id: string };
  expect(typeof client.client_id).toBe("string");
  return client.client_id;
}
export function oauthAuthorization(baseUrl: string, clientId: string, scopes: string) {
  const verifier = randomBytes(32).toString("base64url"),
    state = randomBytes(16).toString("hex");
  const url = new URL("/api/auth/oauth2/authorize", baseUrl);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: oauthCallback,
    response_type: "code",
    scope: scopes,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: baseUrl + "/api/mcp",
    prompt: "consent",
  }).toString();
  return { url: url.toString(), verifier, state };
}
