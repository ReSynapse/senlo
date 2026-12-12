import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { createTestApp, mergeCookies, ORIGIN } from "../support/app.ts";

const callback = "https://client.example.test/callback";
const requested =
  "openid profile offline_access profile:read mail:read mail:draft mail:manage categories:manage";
function authorization(clientId: string, scope = requested) {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("hex");
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback,
    response_type: "code",
    scope,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: ORIGIN + "/api/mcp",
    prompt: "consent",
  });
  return { verifier, state, query };
}
async function register(t: Awaited<ReturnType<typeof createTestApp>>) {
  const response = await t.request("/api/auth/oauth2/register", {
    method: "POST",
    body: JSON.stringify({
      client_name: "OAuth journey client",
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: requested,
    }),
  });
  assert.equal(response.status, 201);
  const data = (await response.json()) as { client_id: string };
  assert.equal(typeof data.client_id, "string");
  return data.client_id;
}
async function location(response: Response) {
  const header = response.headers.get("location");
  if (header) return new URL(header, ORIGIN);
  const data = (await response.json()) as { redirect?: boolean; url?: unknown };
  assert.equal(
    typeof data.url,
    "string",
    `status ${response.status}; keys ${Object.keys(data).join(",")}`,
  );
  return new URL(data.url as string, ORIGIN);
}
async function exchange(
  t: Awaited<ReturnType<typeof createTestApp>>,
  body: Record<string, string>,
) {
  return t.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
}

test("real OAuth consent, PKCE exchange and refresh produce scoped MCP access which disconnect revokes", async () => {
  const t = await createTestApp();
  const originalFetch = globalThis.fetch;
  try {
    const owner = await t.signUp("oauth-owner@example.test", "OAuth Owner");
    const clientId = await register(t),
      request = authorization(clientId);
    const authorize = await t.request("/api/auth/oauth2/authorize?" + request.query, {
      cookie: owner.cookie,
      headers: { accept: "text/html" },
    });
    const consent = await location(authorize);
    assert.equal(consent.pathname, "/consent");
    const decision = await t.request("/api/auth/oauth2/consent", {
      method: "POST",
      cookie: mergeCookies(owner.cookie, authorize),
      body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
    });
    assert.equal(decision.status, 200);
    const returnTo = await location(decision);
    assert.equal(returnTo.origin + returnTo.pathname, callback);
    assert.equal(returnTo.searchParams.get("state"), request.state);
    const code = returnTo.searchParams.get("code");
    assert.ok(code);
    const parameters = {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: request.verifier,
      redirect_uri: callback,
      resource: ORIGIN + "/api/mcp",
    };
    const tokenResponse = await exchange(t, parameters);
    assert.equal(tokenResponse.status, 200);
    const token = (await tokenResponse.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
      scope: string;
      token_type: string;
    };
    assert.equal(token.token_type, "Bearer");
    assert.equal(token.expires_in, 300);
    assert.equal(typeof token.access_token, "string");
    assert.equal(typeof token.refresh_token, "string");
    assert.ok(token.scope.split(" ").includes("profile:read"), `Granted scopes: ${token.scope}`);
    const claims = JSON.parse(
      Buffer.from(token.access_token.split(".")[1]!, "base64url").toString(),
    );
    assert.ok(
      typeof claims.scope === "string" && claims.scope.split(" ").includes("profile:read"),
      `Resource scopes: ${JSON.stringify(claims.scope)}`,
    );
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === ORIGIN + "/api/auth/jwks")
        throw new Error("The MCP route fetched its own key set over HTTP.");
      return originalFetch(input, init);
    };
    const profile = (bearer: string) =>
      t.request("/api/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_profile", arguments: {} },
        }),
      });
    const issuedGrants = (await (
      await t.request("/api/agent-grants", { cookie: owner.cookie })
    ).json()) as { grants: { scopes: string[] }[] };
    assert.ok(issuedGrants.grants[0]?.scopes.includes("profile:read"));
    assert.ok(issuedGrants.grants[0]?.scopes.includes("mail:manage"));
    assert.ok(issuedGrants.grants[0]?.scopes.includes("categories:manage"));
    const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
      mailboxes: { id: string }[];
    };
    const { createDb } = await import("../../src/worker/db/client.ts");
    const { mailbox } = await import("../../src/worker/db/schema/index.ts");
    const { eq } = await import("drizzle-orm");
    const [box] = await createDb(t.env.DB)
      .select()
      .from(mailbox)
      .where(eq(mailbox.id, boxes.mailboxes[0]!.id));
    const management = await t.request("/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.access_token}`,
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "create_category",
          arguments: { organizationId: box!.organizationId, name: "OAuth approved" },
        },
      }),
    });
    assert.equal(management.status, 200);
    const managementRaw = await management.text();
    const managementResult = JSON.parse(
      managementRaw.match(/^data: (.+)$/m)?.[1] || managementRaw,
    ) as { result: { isError?: boolean; structuredContent: { category: { name: string } } } };
    assert.equal(managementResult.result.isError, undefined);
    assert.equal(managementResult.result.structuredContent.category.name, "OAuth approved");
    const firstProfile = await profile(token.access_token);
    assert.equal(
      firstProfile.status,
      200,
      firstProfile.headers.get("www-authenticate") ?? "No challenge",
    );
    const profileRaw = await firstProfile.text();
    const profileResult = JSON.parse(profileRaw.match(/^data: (.+)$/m)?.[1] || profileRaw) as {
      result: { isError?: boolean; structuredContent: { name: string; email: string } };
    };
    assert.equal(profileResult.result.isError, undefined);
    assert.equal(profileResult.result.structuredContent.name, "OAuth Owner");
    assert.equal(profileResult.result.structuredContent.email, "oauth-owner@example.test");
    // An agent's successful refresh renews the session it was approved in (ADR 0224).
    const sessionExpiry = async () =>
      (await t.env.DB.prepare(
        "SELECT expires_at FROM session s JOIN user u ON u.id=s.user_id WHERE u.email=?",
      )
        .bind("oauth-owner@example.test")
        .first<{ expires_at: number }>())!.expires_at;
    const expireIn = async (ms: number) => {
      const at = Date.now() + ms;
      await t.env.DB.prepare("UPDATE session SET expires_at=?").bind(at).run();
      return at;
    };
    const refresh = (refreshToken: string, client = clientId) =>
      exchange(t, {
        grant_type: "refresh_token",
        client_id: client,
        refresh_token: refreshToken,
        resource: ORIGIN + "/api/mcp",
      });
    const hour = 60 * 60 * 1000;
    // With more than a day left, web use renews the session and its cookie first.
    const twoDays = await expireIn(48 * hour);
    const early = await refresh(token.refresh_token);
    assert.equal(early.status, 200);
    const earlyToken = ((await early.json()) as { refresh_token: string }).refresh_token;
    assert.equal(await sessionExpiry(), twoDays);
    // A refresh the provider rejects renews nothing: a leaked token is no keep-alive.
    const soon = await expireIn(hour);
    assert.notEqual((await refresh(earlyToken, "another-client")).status, 200);
    assert.equal(await sessionExpiry(), soon);
    // The person last opened the app almost a week ago; the agent is still in use.
    const refreshedResponse = await refresh(earlyToken);
    assert.equal(refreshedResponse.status, 200);
    assert.ok((await sessionExpiry()) > Date.now() + 6 * 24 * hour);
    const refreshed = (await refreshedResponse.json()) as {
      access_token: string;
      refresh_token: string;
    };
    assert.equal((await profile(refreshed.access_token)).status, 200);
    const grants = (await (
      await t.request("/api/agent-grants", { cookie: owner.cookie })
    ).json()) as { grants: { id: string; clientName: string; scopes: string[] }[] };
    assert.equal(grants.grants.length, 1);
    assert.equal(grants.grants[0]!.clientName, "OAuth journey client");
    assert.ok(grants.grants[0]!.scopes.includes("mail:draft"));
    const other = await t.signUp("oauth-other@example.test");
    assert.equal(
      (
        await t.request(`/api/agent-grants/${grants.grants[0]!.id}`, {
          method: "DELETE",
          cookie: other.cookie,
        })
      ).status,
      404,
    );
    assert.equal((await profile(refreshed.access_token)).status, 200);
    assert.equal(
      (
        await t.request(`/api/agent-grants/${grants.grants[0]!.id}`, {
          method: "DELETE",
          cookie: owner.cookie,
        })
      ).status,
      200,
    );
    assert.equal((await profile(token.access_token)).status, 401);
    assert.equal((await profile(refreshed.access_token)).status, 401);
    const afterRevoke = await exchange(t, {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshed.refresh_token,
      resource: ORIGIN + "/api/mcp",
    });
    assert.equal(afterRevoke.status, 400);
    assert.equal(((await afterRevoke.json()) as { error: string }).error, "invalid_grant");
    assert.deepEqual(
      (
        (await (await t.request("/api/agent-grants", { cookie: owner.cookie })).json()) as {
          grants: unknown[];
        }
      ).grants,
      [],
    );
    // Reconnecting must not revive a revoked JWT, even when issuance and the
    // replacement grant share the same second (iat alone cannot distinguish it).
    const reconnect = authorization(clientId);
    const restarted = await t.request("/api/auth/oauth2/authorize?" + reconnect.query, {
      cookie: owner.cookie,
      headers: { accept: "text/html" },
    });
    const nextConsent = await location(restarted);
    const nextDecision = await t.request("/api/auth/oauth2/consent", {
      method: "POST",
      cookie: owner.cookie,
      body: JSON.stringify({ accept: true, oauth_query: nextConsent.search.slice(1) }),
    });
    const nextReturn = await location(nextDecision);
    const nextIssued = await exchange(t, {
      grant_type: "authorization_code",
      client_id: clientId,
      code: nextReturn.searchParams.get("code")!,
      code_verifier: reconnect.verifier,
      redirect_uri: callback,
      resource: ORIGIN + "/api/mcp",
    });
    assert.equal(nextIssued.status, 200);
    const replacement = (await nextIssued.json()) as {
      access_token: string;
      refresh_token: string;
    };
    await t.env.DB.prepare("UPDATE oauth_consent SET created_at = ? WHERE client_id = ?")
      .bind(claims.iat * 1000, clientId)
      .run();
    assert.equal((await profile(replacement.access_token)).status, 200);
    assert.equal((await profile(token.access_token)).status, 401);
    assert.equal((await profile(refreshed.access_token)).status, 401);
    // Renewal stops at the session's maximum age, however active the agent.
    const day = 24 * hour;
    const created = Date.now() - 90 * day + 2 * hour;
    await t.env.DB.prepare("UPDATE session SET created_at=?").bind(created).run();
    await expireIn(hour);
    const capped = await refresh(replacement.refresh_token);
    assert.equal(capped.status, 200);
    const cappedToken = ((await capped.json()) as { refresh_token: string }).refresh_token;
    assert.equal(await sessionExpiry(), created + 90 * day);
    // A session that already expired is never revived by its agent.
    const expired = await expireIn(-hour);
    const late = await refresh(cappedToken);
    assert.equal(late.status, 400);
    assert.equal(((await late.json()) as { error: string }).error, "invalid_grant");
    assert.equal(await sessionExpiry(), expired);
    assert.equal((await profile(replacement.access_token)).status, 401);
    // Signing out of the session ends its agent at once.
    await expireIn(hour);
    assert.equal(
      (await t.request("/api/auth/sign-out", { method: "POST", cookie: owner.cookie, body: "{}" }))
        .status,
      200,
    );
    const signedOut = await refresh(cappedToken);
    assert.equal(signedOut.status, 400);
    assert.equal(((await signedOut.json()) as { error: string }).error, "invalid_grant");
    assert.equal(t.logs.filter((entry) => entry.level === "error").length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await t.dispose();
  }
});

test("signed consent rejects tampering and denial returns state without creating a grant", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("oauth-deny@example.test"),
      clientId = await register(t),
      request = authorization(clientId);
    const authorize = await t.request("/api/auth/oauth2/authorize?" + request.query, {
      cookie: owner.cookie,
      headers: { accept: "text/html" },
    });
    const consent = await location(authorize),
      cookie = mergeCookies(owner.cookie, authorize);
    const tampered = new URLSearchParams(consent.search);
    tampered.set("scope", requested + " calendar:manage");
    const rejected = await t.request("/api/auth/oauth2/consent", {
      method: "POST",
      cookie,
      body: JSON.stringify({ accept: true, oauth_query: tampered.toString() }),
    });
    assert.equal(rejected.status, 400);
    assert.equal(((await rejected.json()) as { error: string }).error, "invalid_signature");
    const denied = await t.request("/api/auth/oauth2/consent", {
      method: "POST",
      cookie,
      body: JSON.stringify({ accept: false, oauth_query: consent.search.slice(1) }),
    });
    assert.equal(denied.status, 200);
    const returned = await location(denied);
    assert.equal(returned.origin + returned.pathname, callback);
    assert.equal(returned.searchParams.get("error"), "access_denied");
    assert.equal(returned.searchParams.get("state"), request.state);
    assert.equal(returned.searchParams.has("code"), false);
    assert.deepEqual(
      ((await (await t.request("/api/agent-grants", { cookie })).json()) as { grants: unknown[] })
        .grants,
      [],
    );
  } finally {
    await t.dispose();
  }
});

test("signed-out authorization survives account creation and authorization codes cannot be replayed", async () => {
  const t = await createTestApp();
  try {
    const clientId = await register(t),
      request = authorization(clientId);
    const started = await t.request("/api/auth/oauth2/authorize?" + request.query, {
      headers: { accept: "text/html" },
    });
    const login = await location(started);
    assert.equal(login.pathname, "/sign-in");
    const owner = await t.signUp("oauth-new@example.test");
    const continued = await t.request("/api/auth/oauth2/continue", {
      method: "POST",
      cookie: owner.cookie,
      body: JSON.stringify({ created: true, oauth_query: login.search.slice(1) }),
    });
    assert.equal(continued.status, 200);
    const consent = await location(continued);
    assert.equal(consent.pathname, "/consent");
    const decision = await t.request("/api/auth/oauth2/consent", {
      method: "POST",
      cookie: mergeCookies(owner.cookie, continued),
      body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
    });
    const returned = await location(decision);
    const parameters = {
      grant_type: "authorization_code",
      client_id: clientId,
      code: returned.searchParams.get("code")!,
      code_verifier: request.verifier,
      redirect_uri: callback,
      resource: ORIGIN + "/api/mcp",
    };
    assert.equal((await exchange(t, parameters)).status, 200);
    const replay = await exchange(t, parameters);
    assert.equal(replay.status, 400);
    assert.equal(((await replay.json()) as { error: string }).error, "invalid_grant");
    // Code reuse deliberately invalidates its refresh family; test it separately
    // from disconnect so one revocation cannot mask another.
  } finally {
    await t.dispose();
  }
});

test("a code exchange rejects a wrong PKCE verifier, callback or resource", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("oauth-pkce@example.test"),
      clientId = await register(t);
    for (const invalid of [
      { code_verifier: randomBytes(32).toString("base64url") },
      { redirect_uri: "https://other.example.test/callback" },
      { resource: "https://other.example.test/mcp" },
    ]) {
      const request = authorization(clientId);
      const started = await t.request("/api/auth/oauth2/authorize?" + request.query, {
        cookie: owner.cookie,
        headers: { accept: "text/html" },
      });
      const consent = await location(started);
      const decision = await t.request("/api/auth/oauth2/consent", {
        method: "POST",
        cookie: mergeCookies(owner.cookie, started),
        body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
      });
      const returned = await location(decision);
      const exchanged = await exchange(t, {
        grant_type: "authorization_code",
        client_id: clientId,
        code: returned.searchParams.get("code")!,
        code_verifier: request.verifier,
        redirect_uri: callback,
        resource: ORIGIN + "/api/mcp",
        ...invalid,
      });
      assert.equal(exchanged.status, "code_verifier" in invalid ? 401 : 400);
      const body = (await exchanged.json()) as { error: string };
      assert.ok(["invalid_grant", "invalid_target", "invalid_request"].includes(body.error));
    }
  } finally {
    await t.dispose();
  }
});
