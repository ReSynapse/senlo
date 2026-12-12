import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import {
  enrollFixtureAccountProtection,
  requestWithFixtureActionProof,
} from "../support/account-protection.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { SIGNUP_PROOF_COOKIE } from "../../src/worker/signup-proof.ts";
import { invitation, user } from "../../src/worker/db/schema/index.ts";

const password = "correct-horse-battery";

function registrar(t: Awaited<ReturnType<typeof createTestApp>>) {
  return (email: string) =>
    t.request("/api/auth/sign-up/email", {
      method: "POST",
      body: JSON.stringify({ email, name: "Someone", password }),
    });
}

test("hosted registration without an owner or public signup fails closed", async (context) => {
  for (const APP_ENV of ["staging", "production"]) {
    const t = await createTestApp({ APP_ENV, UNSAFE_OPEN_REGISTRATION: undefined });
    context.after(t.dispose);
    const refused = await registrar(t)("anyone@example.test");
    assert.equal(refused.status, 200);
    assert.equal(((await refused.json()) as { token: unknown }).token, null);
    // The same signup proof cookie as any signup (ADR 0195), and no session.
    assert.deepEqual(
      refused.headers.getSetCookie().map((cookie) => cookie.split("=")[0]),
      [SIGNUP_PROOF_COOKIE],
    );
    assert.deepEqual(
      await createDb(t.env.DB).select().from(user).where(eq(user.email, "anyone@example.test")),
      [],
    );
  }
});

test("production refuses new invitations while the surface is hidden", async (context) => {
  const t = await createTestApp({
    APP_ENV: "production",
    MAIL_DOMAIN: "example.org",
    WORKSPACE_OWNER_EMAIL: "owner@example.org",
    UNSAFE_OPEN_REGISTRATION: undefined,
  });
  context.after(t.dispose);
  const signed = await t.signUp("owner@example.org");
  const cookie = await enrollFixtureAccountProtection(
    t,
    await t.verifyEmail("owner@example.org", signed.cookie),
    password,
  );
  for (const body of [
    { email: "stranger@example.test", role: "member" },
    { email: "stranger@example.test", role: "admin", resend: true },
  ]) {
    const refused = await requestWithFixtureActionProof(t, "/api/auth/organization/invite-member", {
      cookie,
      method: "POST",
      body: JSON.stringify(body),
    });
    assert.equal(refused.status, 403);
    assert.equal(((await refused.json()) as { code: string }).code, "INVITATIONS_UNAVAILABLE");
  }
  assert.deepEqual(await createDb(t.env.DB).select().from(invitation), []);
  assert.equal(t.lastEmail("stranger@example.test"), undefined);
});
