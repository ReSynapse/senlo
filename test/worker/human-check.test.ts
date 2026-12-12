import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { user } from "../../src/worker/db/schema/index.ts";
import { humanCheckSettings } from "../../src/worker/human-check.ts";
import {
  HOSTED_TURNSTILE,
  stubSiteverify as siteverify,
  TURNSTILE_TOKEN,
  type Verdict,
} from "../support/turnstile.ts";

const SITE_KEY = "1x00000000000000000000AA",
  PASS_SECRET = "1x0000000000000000000000000000000AA";
const password = "correct-horse-battery";

function post(
  t: Awaited<ReturnType<typeof createTestApp>>,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  cookie?: string,
) {
  return t.request(`/api/auth/${path}`, {
    method: "POST",
    headers,
    ...(cookie ? { cookie } : {}),
    body: JSON.stringify(body),
  });
}

test("settings stay off without a site key and refuse Cloudflare test keys when hosted", () => {
  assert.equal(humanCheckSettings({ APP_ENV: "development" } as never), null);
  assert.deepEqual(
    humanCheckSettings({ APP_ENV: "development", TURNSTILE_SITE_KEY: SITE_KEY } as never),
    {
      siteKey: SITE_KEY,
      secretKey: PASS_SECRET,
    },
  );
  const hosted = { APP_ENV: "production", APP_URL: "https://mail.example.test" };
  for (const keys of [
    { TURNSTILE_SITE_KEY: SITE_KEY, TURNSTILE_SECRET_KEY: "real-secret" },
    { TURNSTILE_SITE_KEY: "0x4AAAAAAA-real", TURNSTILE_SECRET_KEY: PASS_SECRET },
    { TURNSTILE_SITE_KEY: "0x4AAAAAAA-real" },
  ])
    assert.equal(humanCheckSettings({ ...hosted, ...keys } as never)?.secretKey, null);
  assert.deepEqual(
    humanCheckSettings({
      ...hosted,
      TURNSTILE_SITE_KEY: "0x4AAAAAAA-real",
      TURNSTILE_SECRET_KEY: "0x4AAAAAAA-secret",
    } as never),
    {
      siteKey: "0x4AAAAAAA-real",
      secretKey: "0x4AAAAAAA-secret",
      allowedHostnames: ["mail.example.test"],
    },
  );
});

test("account creation requires a verified token and refusals create nothing", async (context) => {
  let verdict: Verdict = { success: true };
  const calls = siteverify(context, () => verdict);
  const t = await createTestApp({ TURNSTILE_SITE_KEY: SITE_KEY });
  context.after(t.dispose);
  assert.equal(
    ((await (await t.request("/api/registration")).json()) as { turnstileSiteKey: string })
      .turnstileSiteKey,
    SITE_KEY,
  );
  const db = createDb(t.env.DB);
  const signUp = (email: string, headers?: Record<string, string>) =>
    post(t, "sign-up/email", { email, name: "Someone", password }, headers);
  const missing = await signUp("missing@example.test");
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), {
    code: "HUMAN_CHECK_REQUIRED",
    message: "Complete the security check, then try again.",
  });
  const native = await signUp("native@example.test", { "expo-origin": "senlo://" });
  assert.match(
    ((await native.json()) as { message: string }).message,
    /Use ReSynapse Mail on the web/,
  );
  verdict = { success: false };
  const failed = await signUp("failed@example.test", { "x-captcha-response": "spent" });
  assert.equal(failed.status, 403);
  assert.equal(((await failed.json()) as { code: string }).code, "HUMAN_CHECK_FAILED");
  verdict = "down";
  const down = await signUp("down@example.test", { "x-captcha-response": "token" });
  assert.equal(down.status, 503);
  assert.equal(((await down.json()) as { code: string }).code, "HUMAN_CHECK_UNAVAILABLE");
  for (const email of ["missing", "native", "failed", "down"].map((n) => `${n}@example.test`))
    assert.deepEqual(await db.select().from(user).where(eq(user.email, email)), []);
  assert.equal(t.outbox.length, 0);
  assert.ok(t.logs.some((record) => record.humanCheck === "required"));

  verdict = { success: true };
  const ok = await signUp("ok@example.test", { "x-captcha-response": "XXXX.DUMMY.TOKEN.XXXX" });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal(calls.at(-1)?.secret, PASS_SECRET);
  assert.equal(calls.at(-1)?.response, "XXXX.DUMMY.TOKEN.XXXX");
  assert.equal((await db.select().from(user).where(eq(user.email, "ok@example.test"))).length, 1);
  // Sign-in sends no mail; its throttle and MFA protect it, so native and agent sign-in keep working.
  const signIn = await post(t, "sign-in/email", { email: "ok@example.test", password });
  assert.equal(signIn.status, 200);
  assert.equal(calls.length, 3);
});

test("anonymous reset and verification resends need a token; a signed-in resend reaches only its own address", async (context) => {
  const calls = siteverify(context, () => ({ success: true }));
  const t = await createTestApp({ TURNSTILE_SITE_KEY: SITE_KEY });
  context.after(t.dispose);
  const token = { "x-captcha-response": "XXXX.DUMMY.TOKEN.XXXX" };
  const created = await post(
    t,
    "sign-up/email",
    { email: "a@example.test", name: "A", password },
    token,
  );
  assert.equal(created.status, 200);
  await post(t, "sign-up/email", { email: "b@example.test", name: "B", password }, token);
  const cookie = created.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const sent = () => t.outbox.length;
  const before = sent();

  for (const [path, body] of [
    ["request-password-reset", { email: "a@example.test", redirectTo: "/reset-password" }],
    ["send-verification-email", { email: "b@example.test", callbackURL: "/app?verified=1" }],
  ] as const) {
    const refused = await post(t, path, body);
    assert.equal(refused.status, 400, path);
    assert.equal(((await refused.json()) as { code: string }).code, "HUMAN_CHECK_REQUIRED");
    // A cookie that names no session does not exempt anyone.
    const forged = await post(t, path, body, {}, "better-auth.session_token=forged");
    assert.equal(forged.status, 400, path);
  }
  assert.equal(sent(), before);

  assert.equal(
    (
      await post(
        t,
        "request-password-reset",
        {
          email: "a@example.test",
          redirectTo: "/reset-password",
        },
        token,
      )
    ).status,
    200,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(t.outbox.at(-1)?.template, "reset-password");
  assert.equal(t.outbox.at(-1)?.to, "a@example.test");

  const checks = calls.length;
  const own = await post(
    t,
    "send-verification-email",
    { email: "b@example.test", callbackURL: "/app?verified=1" },
    {},
    cookie,
  );
  assert.equal(own.status, 200, await own.clone().text());
  assert.equal(calls.length, checks);
  await new Promise((resolve) => setTimeout(resolve, 10));
  const last = t.outbox.at(-1);
  assert.equal(last?.template, "verify-email");
  assert.equal(last?.to, "a@example.test");
});

test("a hosted environment with test keys or no secret refuses protected requests", async (context) => {
  const calls = siteverify(context, () => ({ success: true }));
  for (const keys of [
    { TURNSTILE_SITE_KEY: SITE_KEY, TURNSTILE_SECRET_KEY: PASS_SECRET },
    { TURNSTILE_SITE_KEY: "0x4AAAAAAA-real" },
  ]) {
    const t = await createTestApp({ APP_ENV: "staging", ...keys });
    context.after(t.dispose);
    const refused = await post(
      t,
      "sign-up/email",
      { email: "hosted@example.test", name: "Hosted", password },
      { "x-captcha-response": "XXXX.DUMMY.TOKEN.XXXX" },
    );
    assert.equal(refused.status, 503);
    assert.equal(((await refused.json()) as { code: string }).code, "HUMAN_CHECK_UNAVAILABLE");
  }
  assert.equal(calls.length, 0);
});

test("hosted tokens must have been solved on the environment's own hostname", async (context) => {
  let hostname = "elsewhere.test";
  siteverify(context, () => ({ success: true, hostname }));
  const t = await createTestApp({ APP_ENV: "staging", ...HOSTED_TURNSTILE });
  context.after(t.dispose);
  const attempt = (email: string) =>
    post(t, "sign-up/email", { email, name: "Hosted", password }, TURNSTILE_TOKEN);
  assert.equal((await attempt("elsewhere@example.test")).status, 403);
  hostname = "app.test";
  assert.equal((await attempt("here@example.test")).status, 200);
});
