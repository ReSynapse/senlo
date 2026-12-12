import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp, ORIGIN } from "../support/app.ts";
import { initializeAccountSecurityEnvironment } from "../../src/worker/account-security.ts";
import { SIGNUP_PROOF_COOKIE } from "../../src/worker/signup-proof.ts";

const OWNER = "resend-owner@example.test";
const PATH = "/api/auth/send-verification-email";
const CALLBACK = `${ORIGIN}/app`;

async function fixture() {
  const app = await createTestApp({
    APP_ENV: "staging",
    WORKSPACE_OWNER_EMAIL: OWNER,
  });
  try {
    await initializeAccountSecurityEnvironment(app.env.DB, app.env.AUTH_SECURITY_GENERATION!);
    const signup = await app.signUp(OWNER);
    // Only the signup proof (ADR 0195), so a link opened in this browser signs it in.
    assert.match(
      signup.cookie,
      new RegExp(`^${SIGNUP_PROOF_COOKIE.replace(".", "\\.")}=[^;]+$`),
      "hosted unverified signup must not establish a session",
    );
    app.outbox.length = 0;
    return Object.assign(app, { proof: signup.cookie });
  } catch (error) {
    await app.dispose();
    throw error;
  }
}

function resend(app: Awaited<ReturnType<typeof fixture>>, email = OWNER, callbackURL = CALLBACK) {
  return app.request(PATH, {
    method: "POST",
    body: JSON.stringify({ email, callbackURL }),
  });
}

async function verified(app: Awaited<ReturnType<typeof fixture>>) {
  const row = await app.env.DB.prepare("SELECT email_verified AS verified FROM user WHERE email=?")
    .bind(OWNER)
    .first<{ verified: number }>();
  assert.ok(row, "the hosted owner fixture exists");
  return row.verified;
}

test("signed-out unknown and verified addresses receive the same generic outcome with no mail or session", async (ctx) => {
  const app = await fixture();
  ctx.after(app.dispose);
  const unverified = await resend(app);
  assert.equal(unverified.status, 200);
  const generic = await unverified.json();
  assert.deepEqual(generic, { status: true });
  await app.verifyEmail(OWNER, app.proof);
  assert.equal(await verified(app), 1);
  app.outbox.length = 0;
  const before = await app.env.DB.prepare(
    "SELECT (SELECT count(*) FROM user) AS users, (SELECT count(*) FROM session) AS sessions",
  ).first<{ users: number; sessions: number }>();

  for (const email of ["unknown-resend@example.test", OWNER]) {
    const response = await resend(app, email);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), generic);
    assert.deepEqual(response.headers.getSetCookie(), []);
    assert.equal(app.outbox.length, 0);
  }
  assert.equal(await verified(app), 1);
  assert.deepEqual(
    await app.env.DB.prepare(
      "SELECT (SELECT count(*) FROM user) AS users, (SELECT count(*) FROM session) AS sessions",
    ).first(),
    before,
  );
  assert.equal(
    await app.request("/api/auth/get-session").then((response) => response.json()),
    null,
  );
});

for (const [label, callbackURL] of [
  ["protocol-relative URL", "//foreign.example.test/app"],
] as const) {
  test(`signed-out verification resend refuses ${label} before sending`, async (ctx) => {
    const app = await fixture();
    ctx.after(app.dispose);
    const response = await resend(app, OWNER, callbackURL);
    assert.equal(response.status, 403);
    assert.equal(((await response.json()) as { code: string }).code, "INVALID_CALLBACK_URL");
    assert.deepEqual(response.headers.getSetCookie(), []);
    assert.equal(app.outbox.length, 0);
    assert.equal(await verified(app), 0);
    assert.equal(await app.request("/api/auth/get-session").then((result) => result.json()), null);
  });
}
