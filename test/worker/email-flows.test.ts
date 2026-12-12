import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { getMe } from "../../src/core/contracts/session.ts";
import { createTestApp, ORIGIN } from "../support/app.ts";

describe("email flows", () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  before(async () => {
    t = await createTestApp();
  });
  after(() => t.dispose());

  test("sign-up sends a verification link that verifies the address", async () => {
    const { cookie } = await t.signUp("verify@example.com");
    const email = t.lastEmail("verify@example.com");
    assert.equal(email?.template, "verify-email");
    assert.ok(email?.link?.startsWith(`${ORIGIN}/api/auth/verify-email`));
    assert.equal(email?.subject, "Confirm your email for Test Product");

    const url = new URL(email!.link!);
    const verified = await t.request(`${url.pathname}${url.search}`, { redirect: "manual" });
    assert.ok(verified.status < 400, `verify-email returned ${verified.status}`);
    const me = getMe.response.parse(await (await t.request("/api/me", { cookie })).json());
    // The cookie cache may still hold the old value; read the source of truth.
    const fresh = await t.request("/api/auth/get-session?disableCookieCache=true", { cookie });
    const session = (await fresh.json()) as { user: { emailVerified: boolean } };
    assert.equal(session.user.emailVerified, true);
    assert.equal(me.user.email, "verify@example.com");
  });

  test("password reset: mail with a link, new password works, old sessions end", async () => {
    const { cookie } = await t.signUp("reset@example.com");
    const requested = await t.request("/api/auth/request-password-reset", {
      method: "POST",
      body: JSON.stringify({ email: "reset@example.com", redirectTo: "/reset-password" }),
    });
    assert.equal(requested.status, 200);
    const email = t.lastEmail("reset@example.com");
    assert.equal(email?.template, "reset-password");

    // The token is only in the fragment: browsers never send it to the Worker.
    const link = new URL(email!.link!);
    assert.equal(link.origin + link.pathname + link.search, `${ORIGIN}/reset-password`);
    const token = new URLSearchParams(link.hash.slice(1)).get("token");
    assert.ok(token);
    assert.equal(email!.text.includes("/api/auth/reset-password/"), false);
    // D1 keeps only a digest of the reset identifier.
    const stored = await t.env.DB.prepare("SELECT identifier FROM verification").all<{
      identifier: string;
    }>();
    assert.ok(stored.results.length > 0);
    assert.ok(stored.results.every((row) => !row.identifier.includes(token)));

    const reset = await t.request("/api/auth/reset-password", {
      method: "POST",
      body: JSON.stringify({ token, newPassword: "a-brand-new-password" }),
    });
    assert.equal(reset.status, 200);
    const signIn = await t.request("/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({ email: "reset@example.com", password: "a-brand-new-password" }),
    });
    assert.equal(signIn.status, 200);
    const old = await t.request("/api/auth/get-session?disableCookieCache=true", { cookie });
    assert.equal(await old.json(), null);
  });

  test("an unknown address gets the same answer and no mail", async () => {
    const before = t.outbox.length;
    const response = await t.request("/api/auth/request-password-reset", {
      method: "POST",
      body: JSON.stringify({ email: "nobody@example.com", redirectTo: "/reset-password" }),
    });
    assert.equal(response.status, 200);
    assert.equal(t.outbox.length, before);
  });

  test("the dev mailbox route is hidden unless the dev mailbox is in use", async () => {
    // The test app uses a capturing sender, not the dev mailbox.
    assert.equal((await t.request("/api/dev/mailbox")).status, 404);
  });
});

test("native reset callbacks are trusted by scheme and revoke sessions while other schemes fail closed", async () => {
  const t = await createTestApp({ APP_ENV: "production", MOBILE_APP_SCHEME: "senlo" });
  try {
    const { cookie } = await t.signUp("native-reset@example.test");
    for (const redirectTo of [
      "untrusted://reset-password",
      "exp://127.0.0.1:8082/--/reset-password",
    ]) {
      const before = t.outbox.length;
      const denied = await t.request("/api/auth/request-password-reset", {
        method: "POST",
        body: JSON.stringify({ email: "native-reset@example.test", redirectTo }),
      });
      assert.ok(denied.status >= 400);
      assert.equal(t.outbox.length, before);
    }
    const requested = await t.request("/api/auth/request-password-reset", {
      method: "POST",
      body: JSON.stringify({
        email: "native-reset@example.test",
        redirectTo: "senlo://reset-password",
      }),
    });
    assert.equal(requested.status, 200);
    const mail = t.lastEmail("native-reset@example.test")!;
    assert.equal(mail.template, "reset-password");
    // The web page hands the fragment token to the exact native screen.
    const url = new URL(mail.link!);
    assert.equal(url.origin + url.pathname, `${ORIGIN}/reset-password`);
    const fragment = new URLSearchParams(url.hash.slice(1));
    assert.equal(fragment.get("app"), "senlo://reset-password");
    const token = fragment.get("token");
    assert.ok(token);
    for (const redirectTo of ["senlo://other-screen", "senlo://reset-password?next=x"]) {
      const before = t.outbox.length;
      const denied = await t.request("/api/auth/request-password-reset", {
        method: "POST",
        body: JSON.stringify({ email: "native-reset@example.test", redirectTo }),
      });
      assert.equal(denied.status, 403);
      assert.equal(t.outbox.length, before);
    }
    assert.equal(
      (
        await t.request("/api/auth/reset-password", {
          method: "POST",
          body: JSON.stringify({ token, newPassword: "native-new-password" }),
        })
      ).status,
      200,
    );
    const stale = await t.request("/api/auth/get-session?disableCookieCache=true", { cookie });
    assert.equal(await stale.json(), null);
    assert.equal(
      (
        await t.request("/api/auth/reset-password", {
          method: "POST",
          body: JSON.stringify({ token, newPassword: "another-password" }),
        })
      ).status,
      400,
    );
  } finally {
    await t.dispose();
  }
});

test("Expo Go reset callbacks are permitted only by the local development origin policy", async () => {
  const t = await createTestApp({ MOBILE_APP_SCHEME: "senlo" });
  try {
    await t.signUp("expo-reset@example.test");
    const redirectTo = "exp://127.0.0.1:8082/--/reset-password";
    const requested = await t.request("/api/auth/request-password-reset", {
      method: "POST",
      body: JSON.stringify({ email: "expo-reset@example.test", redirectTo }),
    });
    assert.equal(requested.status, 200);
    const mail = t.lastEmail("expo-reset@example.test")!;
    const fragment = new URLSearchParams(new URL(mail.link!).hash.slice(1));
    const callback = new URL(fragment.get("app")!);
    assert.equal(callback.protocol, "exp:");
    assert.equal(callback.host, "127.0.0.1:8082");
    assert.equal(callback.pathname, "/--/reset-password");
    assert.ok(fragment.get("token"));
  } finally {
    await t.dispose();
  }
});

test("native verification returns to the exact app screen without a session cookie in the URL", async () => {
  const t = await createTestApp({ MOBILE_APP_SCHEME: "senlo" });
  try {
    const signUp = (email: string, callbackURL: string) =>
      t.request("/api/auth/sign-up/email", {
        method: "POST",
        body: JSON.stringify({
          email,
          name: "Native",
          password: "correct-horse-battery",
          callbackURL,
        }),
      });
    for (const callbackURL of ["senlo://other-screen", "senlo://verified?cookie=x"])
      assert.equal((await signUp("native-denied@example.test", callbackURL)).status, 403);
    assert.equal((await signUp("native-verify@example.test", "senlo://verified")).status, 200);
    const link = new URL(t.lastEmail("native-verify@example.test")!.link!);
    assert.equal(
      (
        await t.request(
          "/api/auth/verify-email?" +
            new URLSearchParams({
              token: link.searchParams.get("token")!,
              callbackURL: "senlo://somewhere-else",
            }),
          { redirect: "manual" },
        )
      ).status,
      403,
    );
    const opened = await t.request(link.pathname + link.search, { redirect: "manual" });
    const location = new URL(opened.headers.get("location")!);
    assert.equal(location.protocol + "//" + location.host, "senlo://verified");
    assert.equal(location.searchParams.has("cookie"), false);
    assert.equal(location.href.includes("session_token"), false);
  } finally {
    await t.dispose();
  }
});
