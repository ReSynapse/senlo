import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { createTestApp, mergeCookies, ORIGIN } from "../support/app.ts";
import { sweepUnusedOAuthClients } from "../../src/worker/oauth-consent.ts";

const callback = "https://agent.example.test/oauth/callback";

async function register(
  t: Awaited<ReturnType<typeof createTestApp>>,
  name: string,
  redirects = [callback],
  extra: Record<string, string> = {},
) {
  const response = await t.request("/api/auth/oauth2/register", {
    method: "POST",
    body: JSON.stringify({
      ...extra,
      client_name: name,
      redirect_uris: redirects,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "openid profile:read mail:read",
    }),
  });
  assert.equal(response.status, 201);
  return ((await response.json()) as { client_id: string }).client_id;
}

test("consent details come from the registered client and the signed request", async (context) => {
  const t = await createTestApp();
  context.after(t.dispose);
  const owner = await t.signUp("consent-owner@example.test");
  const clientId = await register(t, "Your Bank (official)");
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callback,
    response_type: "code",
    scope: "openid profile:read mail:read",
    state: randomBytes(8).toString("hex"),
    code_challenge: createHash("sha256").update(randomBytes(32)).digest("base64url"),
    code_challenge_method: "S256",
    resource: ORIGIN + "/api/mcp",
    prompt: "consent",
  });
  const authorize = await t.request("/api/auth/oauth2/authorize?" + query, {
    cookie: owner.cookie,
    headers: { accept: "text/html" },
  });
  const location = authorize.headers.get("location")
    ? new URL(authorize.headers.get("location")!, ORIGIN)
    : new URL(((await authorize.json()) as { url: string }).url, ORIGIN);
  assert.equal(location.pathname, "/consent");
  const signed = location.search.slice(1),
    cookie = mergeCookies(owner.cookie, authorize);
  const details = (oauth_query: string, credential = cookie) =>
    t.request("/api/auth/oauth2/consent-details", {
      method: "POST",
      cookie: credential,
      body: JSON.stringify({ oauth_query }),
    });
  const ok = await details(signed);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {
    client_id: clientId,
    client_name: "Your Bank (official)",
    redirect_host: "agent.example.test",
    redirect_local: false,
    registration: "dynamic",
    scopes: ["openid", "profile:read", "mail:read"],
  });
  // An edited address bar cannot change the host or scopes the page shows.
  const tampered = new URLSearchParams(signed);
  tampered.set("redirect_uri", "https://evil.example.test/callback");
  assert.equal((await details(tampered.toString())).status, 400);
  const widened = new URLSearchParams(signed);
  widened.set("scope", "openid calendar:manage");
  assert.equal((await details(widened.toString())).status, 400);
  assert.equal((await details(signed, "")).status, 401);
});

test("a native client's loopback redirect may use any port; nothing else may differ", async (context) => {
  const t = await createTestApp();
  context.after(t.dispose);
  const owner = await t.signUp("consent-loopback@example.test");
  // Claude Code declares port-less loopback callbacks and returns on a per-session port.
  const clientId = await register(
    t,
    "Claude Code",
    ["http://localhost/callback", "http://127.0.0.1/callback"],
    { application_type: "native" },
  );
  const signedFor = async (redirect: string) => {
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirect,
      response_type: "code",
      scope: "openid profile:read mail:read",
      state: randomBytes(8).toString("hex"),
      code_challenge: createHash("sha256").update(randomBytes(32)).digest("base64url"),
      code_challenge_method: "S256",
      resource: ORIGIN + "/api/mcp",
      prompt: "consent",
    });
    const authorize = await t.request("/api/auth/oauth2/authorize?" + query, {
      cookie: owner.cookie,
      headers: { accept: "text/html" },
    });
    const location = authorize.headers.get("location")
      ? new URL(authorize.headers.get("location")!, ORIGIN)
      : new URL(((await authorize.json()) as { url: string }).url, ORIGIN);
    return { location, cookie: mergeCookies(owner.cookie, authorize) };
  };
  for (const [redirect, host] of [
    ["http://localhost:3118/callback", "localhost:3118"],
    ["http://127.0.0.1:50211/callback", "127.0.0.1:50211"],
  ] as const) {
    const { location, cookie } = await signedFor(redirect);
    assert.equal(location.pathname, "/consent", redirect);
    const response = await t.request("/api/auth/oauth2/consent-details", {
      method: "POST",
      cookie,
      body: JSON.stringify({ oauth_query: location.search.slice(1) }),
    });
    assert.equal(response.status, 200, redirect);
    const body = (await response.json()) as { redirect_host: string; redirect_local: boolean };
    assert.equal(body.redirect_host, host);
    assert.equal(body.redirect_local, true);
  }
  // A different path on the loopback host is not the registered callback.
  const { location } = await signedFor("http://localhost:3118/other");
  assert.notEqual(location.pathname, "/consent");
});

test("unused self-registered clients are swept after a day; consented ones remain", async (context) => {
  const t = await createTestApp();
  context.after(t.dispose);
  const owner = await t.signUp("sweep-owner@example.test");
  const stale = await register(t, "Abandoned"),
    used = await register(t, "Connected"),
    fresh = await register(t, "Just registered");
  const user = (await t.env.DB.prepare("SELECT id FROM user WHERE email=?")
    .bind("sweep-owner@example.test")
    .first<{ id: string }>())!;
  await t.env.DB.prepare(
    "INSERT INTO oauth_consent(id,client_id,user_id,scopes,created_at,updated_at) VALUES(?,?,?,?,?,?)",
  )
    .bind(crypto.randomUUID(), used, user.id, '["mail:read"]', Date.now(), Date.now())
    .run();
  const old = Date.now() - 2 * 24 * 60 * 60_000;
  await t.env.DB.prepare(
    "UPDATE oauth_client SET created_at=?,updated_at=? WHERE client_id IN (?,?)",
  )
    .bind(old, old, stale, used)
    .run();
  assert.deepEqual(await sweepUnusedOAuthClients(t.env), { deletedClients: 1 });
  const remaining = await t.env.DB.prepare("SELECT client_id FROM oauth_client").all<{
    client_id: string;
  }>();
  assert.deepEqual(remaining.results.map((row) => row.client_id).sort(), [used, fresh].sort());
  assert.ok(owner.cookie);
});
