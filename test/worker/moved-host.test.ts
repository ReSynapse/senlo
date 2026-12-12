import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../../src/worker/app.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { movedTo } from "../../src/worker/middleware/moved-host.ts";
import { createTestApp } from "../support/app.ts";

// ADR 0258: production moved from example.net to mail.example.org.
const hosted = { APP_URL: "https://mail.example.org", REDIRECT_HOSTS: "example.net" };

test("a former host keeps the path and query on APP_URL", () => {
  assert.equal(
    movedTo("https://example.net/reset-password?token=abc&x=1", hosted),
    "https://mail.example.org/reset-password?token=abc&x=1",
  );
  assert.equal(movedTo("https://EXAMPLE.net/", hosted), "https://mail.example.org/");
  assert.equal(
    movedTo("http://example.net:8080/api/mcp", hosted),
    "https://mail.example.org/api/mcp",
  );
});

test("APP_URL itself, unlisted hosts and unconfigured environments are served as they are", () => {
  assert.equal(movedTo("https://mail.example.org/app", hosted), null);
  assert.equal(movedTo("https://www.example.net/app", hosted), null);
  assert.equal(movedTo("https://evil.test/app", hosted), null);
  assert.equal(movedTo("https://example.net/app", { APP_URL: hosted.APP_URL }), null);
  assert.equal(movedTo("https://example.net/app", { REDIRECT_HOSTS: "example.net" }), null);
  // A list naming the app's own host never loops.
  assert.equal(
    movedTo("https://mail.example.org/app", { ...hosted, REDIRECT_HOSTS: "mail.example.org" }),
    null,
  );
  assert.equal(
    movedTo("https://example.net/", { ...hosted, REDIRECT_HOSTS: " other.test , example.net " }),
    "https://mail.example.org/",
  );
});

test("every Worker path on the former host answers 308 before auth, API or recovery checks", async () => {
  const app = createApp();
  // No database: the redirect must not need one, or reach any route.
  const env = { ...hosted, APP_ENV: "production", SERVICE_MODE: "recovery" } as AppBindings;
  for (const [method, path] of [
    ["GET", "/"],
    ["GET", "/healthz"],
    ["GET", "/.well-known/oauth-protected-resource/api/mcp"],
    ["POST", "/api/mcp"],
    ["POST", "/api/auth/sign-in/email"],
    ["GET", "/api/calendar-feeds/abc.ics?x=1"],
  ] as const) {
    const response = await app.request(`https://example.net${path}`, { method }, env);
    assert.equal(response.status, 308, path);
    assert.equal(response.headers.get("location"), `https://mail.example.org${path}`, path);
    assert.equal(response.headers.get("cache-control"), "no-store", path);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", path);
  }
});

test("requests on APP_URL are untouched", async (ctx) => {
  const t = await createTestApp({ REDIRECT_HOSTS: "example.net" });
  ctx.after(t.dispose);
  const response = await t.request("/healthz");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("location"), null);
});

test("the passkey site serves its related origins and redirects everything else", async () => {
  const app = createApp();
  const env = {
    ...hosted,
    PASSKEY_RP_ID: "example.net",
    APP_ENV: "production",
    SERVICE_MODE: "recovery",
  } as AppBindings;
  for (const method of ["GET", "HEAD"]) {
    const response = await app.request("https://example.net/.well-known/webauthn", { method }, env);
    assert.equal(response.status, 200, method);
    assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
    assert.equal(response.headers.get("cache-control"), "public, max-age=300");
    assert.equal(response.headers.get("location"), null);
    if (method === "GET")
      assert.deepEqual(await response.json(), { origins: ["https://mail.example.org"] });
  }
  // Exactly that path and method; everything else on the former host still moves.
  for (const [method, path] of [
    ["POST", "/.well-known/webauthn"],
    ["GET", "/.well-known/webauthn/"],
    ["GET", "/.well-known/oauth-authorization-server"],
  ] as const) {
    const response = await app.request(`https://example.net${path}`, { method }, env);
    assert.equal(response.status, 308, `${method} ${path}`);
  }
  // Only the site publishes it: the www name still moves.
  const www = await app.request("https://www.example.net/.well-known/webauthn", {}, {
    ...env,
    REDIRECT_HOSTS: "example.net,www.example.net",
  } as AppBindings);
  assert.equal(www.status, 308);
  // Without a passkey site elsewhere, the former host redirects that path too.
  const plain = await app.request("https://example.net/.well-known/webauthn", {}, {
    ...hosted,
    APP_ENV: "production",
  } as AppBindings);
  assert.equal(plain.status, 308);
});

test("the app's own host publishes no related origins", async (ctx) => {
  const t = await createTestApp({ PASSKEY_RP_ID: "example.net", REDIRECT_HOSTS: "example.net" });
  ctx.after(t.dispose);
  const response = await t.request("/.well-known/webauthn");
  assert.notEqual(response.status, 200);
});
