import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Hono } from "hono";
import { createTestApp } from "../support/app.ts";
import { HSTS, securityHeaders } from "../../src/worker/middleware/security-headers.ts";
import type { AppEnv } from "../../src/worker/env.ts";

test("hosted Worker responses, including errors, require HTTPS for a year on every subdomain", async (ctx) => {
  const t = await createTestApp();
  ctx.after(t.dispose);
  assert.equal(HSTS, "max-age=31536000; includeSubDomains");
  for (const [path, status] of [
    ["/healthz", 200],
    ["/api/mailboxes", 401],
    ["/api/does-not-exist", 404],
  ] as const) {
    const response = await t.request(path);
    assert.equal(response.status, status, path);
    assert.equal(response.headers.get("strict-transport-security"), HSTS, path);
  }
});

test("plain-http development responses carry no HSTS", async () => {
  const app = new Hono<AppEnv>();
  app.use(securityHeaders);
  app.get("/", (c) => c.text("ok"));
  const local = await app.request("http://localhost:5173/");
  assert.equal(local.headers.get("strict-transport-security"), null);
  assert.equal(local.headers.get("x-content-type-options"), "nosniff");
  const hosted = await app.request("https://example.net/");
  assert.equal(hosted.headers.get("strict-transport-security"), HSTS);
});

test("static app documents send the same HSTS, never preload", async () => {
  const rules = await readFile(new URL("../../public/_headers", import.meta.url), "utf8");
  const global = rules.slice(rules.indexOf("/*\n"), rules.indexOf("\n\n", rules.indexOf("/*\n")));
  assert.match(global, /^\s+Strict-Transport-Security: max-age=31536000; includeSubDomains$/m);
  assert.doesNotMatch(rules, /preload/);
});
