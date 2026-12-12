import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { initializeAccountSecurityEnvironment } from "../../src/worker/account-security.ts";
import { SIGN_IN_POLICY, signInThrottleKey } from "../../src/worker/account-security-sign-in.ts";
import { SECURITY_NOW_SQL } from "../../src/worker/account-security-clock.ts";

const password = "correct-horse-battery";

async function fixture(context: import("node:test").TestContext) {
  const t = await createTestApp({ APP_ENV: "staging" });
  context.after(t.dispose);
  await initializeAccountSecurityEnvironment(t.env.DB, t.env.AUTH_SECURITY_GENERATION!);
  const signIn = (email: string, secret: string, ip: string, cookie?: string) =>
    t.request("/api/auth/sign-in/email", {
      method: "POST",
      cookie,
      headers: { "cf-connecting-ip": ip },
      body: JSON.stringify({ email, password: secret }),
    });
  const refusal = async (response: Response) => {
    assert.equal(response.status, 429);
    return (await response.json()) as { code: string; message: string };
  };
  return { t, signIn, refusal };
}

test("failed sign-ins lock only their source and never block signed-in factor verification", async (context) => {
  const { t, signIn, refusal } = await fixture(context);
  const email = "target@example.test";
  const { cookie } = await t.signUp(email);
  for (let i = 0; i < SIGN_IN_POLICY.sourceLimit - 1; i++)
    assert.equal((await signIn(email, "wrong-password-guess", "198.51.100.1")).status, 401);
  // A correct password refunds the source budget, so only failures accumulate.
  assert.equal((await signIn(email, password, "198.51.100.1")).status, 200);
  for (let i = 0; i < SIGN_IN_POLICY.sourceLimit; i++)
    assert.equal((await signIn(email, "wrong-password-guess", "198.51.100.1")).status, 401);
  const blocked = await refusal(await signIn(email, password, "198.51.100.1"));
  assert.equal(blocked.code, "SECURITY_RATE_LIMITED");
  // The owner elsewhere still signs in, and an existing session still re-authenticates.
  assert.equal((await signIn(email, password, "203.0.113.9")).status, 200);
  assert.equal(
    (
      await t.request("/api/account-security/primary", {
        method: "POST",
        cookie,
        body: JSON.stringify({ password }),
      })
    ).status,
    200,
  );
  const attempts = await t.env.DB.prepare("SELECT attempts FROM account_security").first<{
    attempts: number;
  }>();
  assert.equal(attempts?.attempts, 1, "only the authenticated verification was charged");
  const stored = await t.env.DB.prepare(
    "SELECT id,value FROM verification WHERE identifier='senlo:sign-in-throttle'",
  ).all<{ id: string; value: string }>();
  assert.ok(stored.results.length > 0);
  for (const row of stored.results) {
    assert.match(row.id, /^[0-9a-f]{64}$/);
    assert.match(row.value, /^\d+$/);
  }
});

test("unknown addresses are refused with the same status, code and message", async (context) => {
  const { t, signIn, refusal } = await fixture(context);
  await t.signUp("known@example.test");
  const outcomes = [];
  for (const email of ["known@example.test", "unknown@example.test"]) {
    for (let i = 0; i < SIGN_IN_POLICY.sourceLimit; i++)
      assert.equal((await signIn(email, "wrong-password-guess", "198.51.100.2")).status, 401);
    outcomes.push(await refusal(await signIn(email, "wrong-password-guess", "198.51.100.2")));
  }
  assert.deepEqual(outcomes[0], outcomes[1]);
});

test("a distributed attack leaves sign-in open only to devices that signed in before", async (context) => {
  const { t, signIn, refusal } = await fixture(context);
  const email = "distributed@example.test";
  await t.signUp(email);
  const known = await signIn(email, password, "192.0.2.10");
  assert.equal(known.status, 200);
  const device = mergeCookies("", known)
    .split("; ")
    .filter((pair) => pair.includes("sign_in_device"))
    .join("; ");
  assert.ok(device, "a successful sign-in remembers the device");
  // Stand in for accountLimit failures spread over many addresses.
  for (const address of [email, "nobody-distributed@example.test"])
    await t.env.DB.prepare(
      `INSERT OR REPLACE INTO verification(id,identifier,value,expires_at,created_at,updated_at) VALUES(?,?,?,${SECURITY_NOW_SQL}+?,${SECURITY_NOW_SQL},${SECURITY_NOW_SQL})`,
    )
      .bind(
        await signInThrottleKey(t.env.BETTER_AUTH_SECRET, "account", address),
        "senlo:sign-in-throttle",
        String(SIGN_IN_POLICY.accountLimit),
        SIGN_IN_POLICY.accountWindow,
      )
      .run();
  const fresh = await refusal(await signIn(email, password, "198.51.100.3"));
  const unknown = await refusal(
    await signIn("nobody-distributed@example.test", password, "198.51.100.3"),
  );
  assert.deepEqual(fresh, unknown);
  assert.equal((await signIn(email, password, "198.51.100.3", device)).status, 200);
  // The known device has its own bounded budget.
  for (let i = 0; i < SIGN_IN_POLICY.sourceLimit; i++)
    assert.equal((await signIn(email, "wrong-password-guess", "198.51.100.4", device)).status, 401);
  await refusal(await signIn(email, password, "198.51.100.4", device));
  // A forged device cookie grants nothing.
  await refusal(await signIn(email, password, "198.51.100.5", device.replace(/=.*/, "=forged")));
});
