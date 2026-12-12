import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mergeCookies, ORIGIN, type createTestApp } from "./app.ts";

type Fixture = Awaited<ReturnType<typeof createTestApp>>;
const callback = "https://client.example.test/callback";
const scope = "openid profile offline_access profile:read mail:read";

async function location(response: Response) {
  const header = response.headers.get("location");
  if (header) return new URL(header, ORIGIN);
  return new URL(((await response.json()) as { url: string }).url, ORIGIN);
}

/** A real OAuth consent and PKCE exchange for one account, returning an MCP caller.
 * Restore `globalThis.fetch` with the returned `dispose`. */
export async function connectMcpAgent(t: Fixture, cookie: string) {
  const registered = await t.request("/api/auth/oauth2/register", {
    method: "POST",
    body: JSON.stringify({
      client_name: "Test agent",
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope,
    }),
  });
  assert.equal(registered.status, 201);
  const clientId = ((await registered.json()) as { client_id: string }).client_id;
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback,
    response_type: "code",
    scope,
    state: randomBytes(16).toString("hex"),
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: ORIGIN + "/api/mcp",
    prompt: "consent",
  });
  const authorize = await t.request("/api/auth/oauth2/authorize?" + query, {
    cookie,
    headers: { accept: "text/html" },
  });
  const consent = await location(authorize);
  const decision = await t.request("/api/auth/oauth2/consent", {
    method: "POST",
    cookie: mergeCookies(cookie, authorize),
    body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
  });
  const code = (await location(decision)).searchParams.get("code");
  assert.ok(code, "consent returned a code");
  const exchanged = await t.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: callback,
      resource: ORIGIN + "/api/mcp",
    }).toString(),
  });
  assert.equal(exchanged.status, 200);
  const token = ((await exchanged.json()) as { access_token: string }).access_token;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // A Worker cannot reach its own hostname in production: tokens verify without this request.
    if (url === ORIGIN + "/api/auth/jwks")
      throw new Error("The MCP route fetched its own key set over HTTP.");
    return originalFetch(input, init);
  };
  return {
    profile: () =>
      t.request("/api/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_profile", arguments: {} },
        }),
      }),
    dispose() {
      globalThis.fetch = originalFetch;
    },
  };
}

/** A single call outside the grant runs nothing and returns the step-up result ChatGPT
 * links on, asking for the missing permission (ADR 0170). */
export async function assertStepUp(response: Response, scope: string) {
  const raw = await response.text();
  assert.equal(response.status, 200, raw);
  const line = raw.split("\n").find((entry) => entry.startsWith("data: "));
  const body = JSON.parse(line ? line.slice(6) : raw) as {
    result?: {
      isError?: boolean;
      resultType?: string;
      content: { text: string }[];
      _meta?: Record<string, unknown>;
    };
  };
  assert.equal(body.result?.isError, true, raw);
  assert.equal(JSON.parse(body.result!.content[0]!.text).error.code, "insufficient_scope");
  const [challenge] = body.result!._meta!["mcp/www_authenticate"] as string[];
  assert.match(challenge!, /error="insufficient_scope"/);
  const asked = challenge!.match(/scope="([^"]+)"/)![1]!.split(" ");
  assert.ok(asked.includes(scope), `${scope} missing from ${asked.join(" ")}`);
  return body.result!;
}
