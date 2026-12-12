import assert from "node:assert/strict";
import { test } from "node:test";
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import { symmetricEncrypt } from "better-auth/crypto";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { initializeAccountSecurityEnvironment } from "../../src/worker/account-security.ts";

const password = "correct-horse-battery";

async function enrolled(context: import("node:test").TestContext, email: string) {
  const app = await createTestApp({ APP_ENV: "staging" });
  context.after(app.dispose);
  await initializeAccountSecurityEnvironment(app.env.DB, app.env.AUTH_SECURITY_GENERATION!);
  const signed = await app.signUp(email);
  let cookie = await app.verifyEmail(email, signed.cookie);
  const post = (path: string, body: unknown) =>
    app.request(path, { cookie, method: "POST", body: JSON.stringify(body) });
  assert.equal((await post("/api/account-security/primary", { password })).status, 200);
  const started = await post("/api/account-security/enrollment", {});
  assert.equal(started.status, 200);
  const setup = (await started.json()) as {
    enrollmentId: string;
    manualKey: string;
    recoveryCodes: string[];
  };
  const secret = new TextDecoder().decode(base32.decode(setup.manualKey));
  const confirmed = await post("/api/account-security/enrollment/verify", {
    enrollmentId: setup.enrollmentId,
    code: await createOTP(secret, { digits: 6, period: 30 }).totp(),
    recoverySaved: true,
  });
  assert.equal(confirmed.status, 200);
  cookie = mergeCookies(cookie, confirmed);
  const stored = async () =>
    (await app.env.DB.prepare("SELECT recovery_codes FROM account_factor").first<{
      recovery_codes: string;
    }>())!.recovery_codes;
  return { app, codes: setup.recoveryCodes, stored, post };
}

test("offline recovery codes are stored as keyed digests and stay single-use", async (context) => {
  const f = await enrolled(context, "digest-owner@example.test");
  const stored = await f.stored();
  assert.match(stored, /^hmac-sha256:\[/);
  for (const code of f.codes) assert.equal(stored.includes(code), false);
  assert.equal(JSON.parse(stored.slice("hmac-sha256:".length)).length, 10);
  assert.equal((await f.post("/api/account-security/recover", { code: f.codes[3] })).status, 200);
  const after = JSON.parse((await f.stored()).slice("hmac-sha256:".length)) as string[];
  assert.equal(after.length, 9);
  assert.equal((await f.post("/api/account-security/recover", { code: f.codes[3] })).status, 409);
  // The refusal is the consumed code, not the restricted session: an unused one still works.
  assert.equal((await f.post("/api/account-security/recover", { code: f.codes[4] })).status, 200);
});

test("legacy encrypted recovery codes still work once and are rewritten as digests", async (context) => {
  const f = await enrolled(context, "legacy-owner@example.test");
  const legacy = await symmetricEncrypt({
    key: f.app.env.ACCOUNT_FACTOR_KEY!,
    data: JSON.stringify(f.codes),
  });
  await f.app.env.DB.prepare("UPDATE account_factor SET recovery_codes=?").bind(legacy).run();
  assert.equal((await f.post("/api/account-security/recover", { code: f.codes[0] })).status, 200);
  const migrated = await f.stored();
  assert.match(migrated, /^hmac-sha256:\[/);
  assert.equal(JSON.parse(migrated.slice("hmac-sha256:".length)).length, 9);
  for (const code of f.codes) assert.equal(migrated.includes(code), false);
  assert.equal((await f.post("/api/account-security/recover", { code: f.codes[0] })).status, 409);
});
