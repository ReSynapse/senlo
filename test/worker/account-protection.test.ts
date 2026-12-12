import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { securityObjectStore } from "../../src/worker/account-security-guard.ts";
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { initializeAccountSecurityEnvironment } from "../../src/worker/account-security.ts";

test("hosted enrollment is optional, then restricted until verified primary, authenticator and saved recovery material", async (ctx) => {
  const app = await createTestApp({ APP_ENV: "staging" });
  ctx.after(app.dispose);
  await initializeAccountSecurityEnvironment(app.env.DB, app.env.AUTH_SECURITY_GENERATION!);
  const email = "account-enrollment@example.test";
  let { cookie } = await app.signUp(email);
  cookie = await app.verifyEmail(email, cookie);
  // MFA is optional everywhere (ADR 0171): an unenrolled hosted account opens private data.
  assert.equal((await app.request("/api/me", { cookie })).status, 200);
  const before = await app.request("/api/account-security", { cookie });
  assert.equal(before.status, 200);
  const unenrolled = (await before.json()) as { state: string; mandatory: boolean };
  assert.equal(unenrolled.state, "unenrolled");
  assert.equal(unenrolled.mandatory, false);
  const denied = await app.request("/api/account-security/enrollment", {
    cookie,
    method: "POST",
    body: "{}",
  });
  assert.equal(denied.status, 403);
  const primary = await app.request("/api/account-security/primary", {
    cookie,
    method: "POST",
    body: JSON.stringify({ password: "correct-horse-battery" }),
  });
  assert.equal(primary.status, 200);
  assert.equal(((await primary.json()) as { primaryReady: boolean }).primaryReady, true);
  const started = await app.request("/api/account-security/enrollment", {
    cookie,
    method: "POST",
    body: "{}",
  });
  assert.equal(started.status, 200);
  const enrollment = (await started.json()) as {
    enrollmentId: string;
    manualKey: string;
    recoveryCodes: string[];
  };
  assert.equal(enrollment.recoveryCodes.length, 10);
  // Starting setup changes nothing until the factor is verified.
  assert.equal((await app.request("/api/me", { cookie })).status, 200);
  const pending = (await (await app.request("/api/account-security", { cookie })).json()) as {
    state: string;
    pendingEnrollment: boolean;
  };
  assert.deepEqual([pending.state, pending.pendingEnrollment], ["unenrolled", true]);
  const secret = new TextDecoder().decode(base32.decode(enrollment.manualKey));
  const code = await createOTP(secret, { digits: 6, period: 30 }).totp();
  const confirmed = await app.request("/api/account-security/enrollment/verify", {
    cookie,
    method: "POST",
    body: JSON.stringify({
      enrollmentId: enrollment.enrollmentId,
      code,
      recoverySaved: true,
    }),
  });
  assert.equal(
    confirmed.status,
    200,
    JSON.stringify(
      app.logs.filter((r) => r.event === "http.unhandled_error").map((r) => ({ error: r.error })),
    ),
  );
  assert.equal(((await confirmed.json()) as { state: string }).state, "assured");
  const old = cookie;
  cookie = mergeCookies(cookie, confirmed);
  assert.equal((await app.request("/api/me", { cookie })).status, 200);
  assert.equal((await app.request("/api/me", { cookie: old })).status, 401);
  const guard = await app.env.DB.prepare("SELECT count(*) AS n FROM batch_guard").first<{
    n: number;
  }>();
  assert.equal(guard!.n, 0);
  const notices = app.outbox.filter((message) => message.template === "account-security-change");
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.to, email);
  assert.equal(/https?:|otpauth:/.test(notices[0]!.text), false);
  const serialized = JSON.stringify({ logs: app.logs, notices });
  assert.equal(serialized.includes(enrollment.manualKey), false);
  assert.equal(serialized.includes(code), false);
  for (const recovery of enrollment.recoveryCodes)
    assert.equal(serialized.includes(recovery), false);
  assert.equal((await app.request("/api/auth/list-sessions", { cookie })).status, 403);
  const passwordBody = JSON.stringify({
    currentPassword: "correct-horse-battery",
    newPassword: "different-valid-password",
    revokeOtherSessions: false,
  });
  const proofResponse = await app.request("/api/account-security/step-up", {
    cookie,
    method: "POST",
    body: JSON.stringify({
      method: "POST",
      path: "/api/auth/change-password",
      bodySha256: createHash("sha256").update(passwordBody).digest("hex"),
    }),
  });
  assert.equal(proofResponse.status, 200);
  const proof = (await proofResponse.json()) as { proofId: string };
  const changed = await app.request("/api/auth/change-password", {
    cookie,
    method: "POST",
    body: passwordBody,
    headers: { "X-Senlo-Action-Proof": proof.proofId },
  });
  assert.equal(changed.status, 200);
  assert.equal((await app.request("/api/me", { cookie })).status, 401);
  assert.equal(
    (
      await app.request("/api/auth/sign-in/email", {
        method: "POST",
        body: JSON.stringify({ email, password: "correct-horse-battery" }),
      })
    ).status,
    401,
  );
  const signedIn = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    body: JSON.stringify({ email, password: "different-valid-password" }),
  });
  assert.equal(signedIn.status, 200);
  const freshCookie = mergeCookies("", signedIn);
  const fresh = await app.request("/api/account-security", {
    cookie: freshCookie,
  });
  assert.equal(((await fresh.json()) as { state: string }).state, "challenge-required");
  assert.equal((await app.request("/api/me", { cookie: freshCookie })).status, 403);
  assert.equal(
    app.outbox.filter((message) => message.template === "account-security-change").length,
    2,
  );
  const personal = await app.env.DB.prepare("SELECT count(*) AS n FROM oauth_consent").first<{
    n: number;
  }>();
  assert.equal(personal!.n, 0);
});

test("retained request R2 reads and multipart handles recheck authority before actual effects", async () => {
  let admitted = true,
    reads = 0,
    writes = 0;
  const upload = {
    uploadId: "synthetic",
    key: "synthetic",
    async uploadPart() {
      writes++;
      return { partNumber: 1, etag: "synthetic" };
    },
    async complete() {
      writes++;
      return {};
    },
    async abort() {
      writes++;
    },
  };
  const raw = {
    async get() {
      reads++;
      return null;
    },
    async createMultipartUpload() {
      return upload;
    },
    resumeMultipartUpload() {
      return upload;
    },
  } as unknown as R2Bucket;
  const bucket = securityObjectStore(raw, async () => {
    if (!admitted) throw new Error("authority_revoked");
  });
  const read = bucket.get.bind(bucket),
    created = await bucket.createMultipartUpload("synthetic"),
    resumed = bucket.resumeMultipartUpload("synthetic", "synthetic");
  admitted = false;
  await assert.rejects(read("synthetic"), /authority_revoked/);
  await assert.rejects(created.uploadPart(1, new Uint8Array([1])), /authority_revoked/);
  await assert.rejects(created.complete([]), /authority_revoked/);
  await assert.rejects(resumed.abort(), /authority_revoked/);
  assert.equal(reads, 0);
  assert.equal(writes, 0);
});
