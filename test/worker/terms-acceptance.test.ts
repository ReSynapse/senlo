import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { publicSignupEnabled } from "../../src/worker/public-mail.ts";
import { HOSTED_TURNSTILE } from "../support/turnstile.ts";

const VERSION = "2026-10-29";

test("acceptance requires a session and a published version", async (context) => {
  const t = await createTestApp();
  context.after(t.dispose);
  const anonymous = await t.request("/api/account-security/terms", {
    method: "POST",
    body: JSON.stringify({ version: VERSION }),
  });
  assert.equal(anonymous.status, 401);
  // Without a configured version nothing is required and sign-up stays unchanged.
  const { cookie } = await t.signUp("plain@example.test");
  assert.equal((await t.request("/api/me", { cookie })).status, 200);
  const none = await t.request("/api/account-security/terms", {
    cookie,
    method: "POST",
    body: JSON.stringify({ version: VERSION }),
  });
  assert.equal(none.status, 409);
});

test("public signup does not open without a published terms version", () => {
  const env = {
    PUBLIC_SIGNUP_ENABLED: "true",
    PUBLIC_MAIL_DOMAIN: "senlo.test",
    MAIL_DOMAIN: "example.org",
    // Hosted public signup also needs Turnstile (ADR 0155).
    ...HOSTED_TURNSTILE,
  } as Parameters<typeof publicSignupEnabled>[0];
  assert.throws(() => publicSignupEnabled(env), /terms version/);
  assert.equal(publicSignupEnabled({ ...env, TERMS_VERSION: VERSION }), true);
  assert.throws(
    () => publicSignupEnabled({ ...env, TERMS_VERSION: "not a version" }),
    /TERMS_VERSION/,
  );
});
