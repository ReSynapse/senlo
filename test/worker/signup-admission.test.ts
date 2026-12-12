import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { HOSTED_TURNSTILE, stubSiteverify, TURNSTILE_TOKEN } from "../support/turnstile.ts";
import { registrationInfo } from "../../src/core/contracts/onboarding.ts";

const CODE = "Fixture-Friends-Code";
const publicConfig = {
  PUBLIC_SIGNUP_ENABLED: "true",
  PUBLIC_MAIL_DOMAIN: "senlo.test",
  MAIL_DOMAIN: "example.org",
  WORKSPACE_OWNER_EMAIL: "owner@example.org",
  TERMS_VERSION: "2026-10-29",
  SIGNUP_INVITE_CODE: CODE,
};
type App = Awaited<ReturnType<typeof createTestApp>>;

function signUp(t: App, email: string, extra: Record<string, unknown>) {
  return t.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: TURNSTILE_TOKEN,
    body: JSON.stringify({
      name: "Friend",
      email,
      password: "correct-horse-battery",
      termsVersion: "2026-10-29",
      ...extra,
    }),
  });
}
async function users(t: App) {
  return (await t.env.DB.prepare("SELECT count(*) AS n FROM user").first<{ n: number }>())!.n;
}

test("the reserved address signs in and resets the password as the recovery email", async () => {
  const t = await createTestApp(publicConfig);
  try {
    const created = await signUp(t, "reader@example.test", {
      inviteCode: CODE,
      localPart: "reader.one",
    });
    assert.equal(created.status, 200, await created.clone().text());
    await t.verifyEmail("reader@example.test", mergeCookies("", created));
    const signIn = (email: string, password = "correct-horse-battery") =>
      t.request("/api/auth/sign-in/email", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
    for (const email of [
      "reader.one@senlo.test",
      " Reader.One@SENLO.test ",
      "reader@example.test",
    ]) {
      const response = await signIn(email);
      assert.equal(response.status, 200, `${email}: ${await response.clone().text()}`);
      assert.equal(
        ((await response.json()) as { user: { email: string } }).user.email,
        "reader@example.test",
      );
    }
    assert.equal((await signIn("reader.one@senlo.test", "wrong-password-guess")).status, 401);
    // An unreserved address answers like any unknown email.
    assert.equal((await signIn("nobody.here@senlo.test")).status, 401);
    // Only the platform domain resolves; the same name elsewhere is an ordinary email.
    assert.equal((await signIn("reader.one@example.test")).status, 401);
    const mail = t.outbox.length;
    const reset = await t.request("/api/auth/request-password-reset", {
      method: "POST",
      headers: TURNSTILE_TOKEN,
      body: JSON.stringify({
        email: "reader.one@senlo.test",
        redirectTo: "https://app.test/reset-password",
      }),
    });
    assert.equal(reset.status, 200, await reset.clone().text());
    assert.deepEqual(
      t.outbox.slice(mail).map((m) => m.to),
      ["reader@example.test"],
      "the reset goes to the recovery email, never the platform address",
    );
  } finally {
    await t.dispose();
  }
});

test("a hosted single-owner installation reports signup closed and admits only its owner", async (context) => {
  stubSiteverify(context);
  const t = await createTestApp({
    ...publicConfig,
    ...HOSTED_TURNSTILE,
    APP_ENV: "staging",
    PUBLIC_SIGNUP_ENABLED: "false",
    TERMS_VERSION: "",
    SIGNUP_INVITE_CODE: undefined,
    UNSAFE_OPEN_REGISTRATION: undefined,
  });
  try {
    const info = registrationInfo.response.parse(
      await (await t.request(registrationInfo.path)).json(),
    );
    assert.deepEqual([info.publicSignup, info.signupOpen], [false, false]);
    // A refused signup answers like any other and creates nothing (ADR 0195).
    await signUp(t, "stranger@example.test", { termsVersion: undefined });
    assert.equal(await users(t), 0);
    const owner = await signUp(t, "owner@example.org", { termsVersion: undefined });
    assert.equal(owner.status, 200, await owner.clone().text());
    assert.equal(await users(t), 1);
  } finally {
    await t.dispose();
  }
});
