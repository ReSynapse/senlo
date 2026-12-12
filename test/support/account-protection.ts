import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import * as contracts from "../../src/core/contracts/account-security.ts";
import { initializeAccountSecurityEnvironment } from "../../src/worker/account-security.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { account } from "../../src/worker/db/schema/auth.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { mergeCookies } from "./app.ts";

interface ProtectionFixture {
  env: AppBindings;
  request(path: string, init?: RequestInit & { cookie?: string }): Promise<Response>;
}

/** Runs the actual owned-account ceremony. No factor or session assurance is seeded. */
export async function enrollFixtureAccountProtection(
  fixture: ProtectionFixture,
  cookie: string,
  password: string,
) {
  assert.ok(
    fixture.env.AUTH_SECURITY_GENERATION,
    "fixture must declare its environment generation",
  );
  await initializeAccountSecurityEnvironment(fixture.env.DB, fixture.env.AUTH_SECURITY_GENERATION);
  const primary = await fixture.request(contracts.verifyAccountPrimary.path, {
    cookie,
    method: "POST",
    body: JSON.stringify({ password }),
  });
  assert.equal(primary.status, 200, "fixture primary authentication must succeed");
  cookie = mergeCookies(cookie, primary);
  const started = await fixture.request(contracts.startAccountEnrollment.path, {
    cookie,
    method: "POST",
    body: "{}",
  });
  assert.equal(started.status, 200, "fixture enrollment must start");
  const parsed = contracts.startAccountEnrollment.response.safeParse(await started.json());
  assert.ok(parsed.success, "fixture enrollment must match its contract");
  const setup = parsed.data;
  // Keep synthetic recovery material in memory and explicitly acknowledge all codes.
  assert.equal(new Set(setup.recoveryCodes).size, setup.recoveryCodes.length);
  assert.ok(setup.recoveryCodes.every((code) => code.length >= 16));
  const secret = new TextDecoder().decode(base32.decode(setup.manualKey));
  const code = await createOTP(secret, { digits: 6, period: 30 }).totp();
  const verified = await fixture.request(contracts.confirmAccountEnrollment.path, {
    cookie,
    method: "POST",
    body: JSON.stringify({ enrollmentId: setup.enrollmentId, code, recoverySaved: true }),
  });
  assert.equal(verified.status, 200, "fixture authenticator verification must succeed");
  const status = contracts.accountSecurityStatus.safeParse(await verified.json());
  assert.ok(status.success, "fixture assurance must match its contract");
  assert.equal(status.data.state, "assured");
  cookie = mergeCookies(cookie, verified);
  const readback = await fixture.request(contracts.getAccountSecurity.path, { cookie });
  assert.equal(readback.status, 200, "rotated fixture session must be readable");
  const current = contracts.accountSecurityStatus.safeParse(await readback.json());
  assert.ok(current.success, "rotated fixture session must match its contract");
  assert.equal(current.data.state, "assured");
  return cookie;
}

/** Mint one exact proof, then issue the reviewed request once. Never retries a write. */
export async function requestWithFixtureActionProof(
  fixture: ProtectionFixture,
  path: string,
  init: RequestInit & { cookie: string; method: "POST" | "PUT" | "PATCH" | "DELETE" },
) {
  assert.ok(init.body === undefined || typeof init.body === "string", "use exact serialized bytes");
  const body = init.body ?? "";
  const response = await fixture.request(contracts.authorizeAccountAction.path, {
    cookie: init.cookie,
    method: "POST",
    body: JSON.stringify({
      method: init.method,
      path,
      bodySha256: createHash("sha256").update(body).digest("hex"),
    }),
  });
  assert.equal(response.status, 200, "fixture must approve this exact action before dispatch");
  const result = contracts.authorizeAccountAction.response.safeParse(await response.json());
  assert.ok(result.success, "fixture action proof must match its contract");
  const headers = new Headers(init.headers);
  headers.set("X-Senlo-Action-Proof", result.data.proofId);
  return fixture.request(path, { ...init, headers });
}

/** Adds only a primary credential to a newly-created, trusted synthetic fixture user.
 * The actual sign-in and enrollment own all session/factor assurance. */
export async function assureSyntheticFixtureAccount(
  fixture: ProtectionFixture,
  cookie: string,
  input: { userId: string; email: string; credentialId: string },
) {
  fixture.env.AUTH_SECURITY_GENERATION = "synthetic-route-fixture-security-generation";
  fixture.env.ACCOUNT_FACTOR_KEY = "synthetic-route-fixture-independent-factor-key-0001";
  const password = "synthetic-route-fixture-primary-password";
  await createDb(fixture.env.DB)
    .insert(account)
    .values({
      id: input.credentialId,
      accountId: input.userId,
      providerId: "credential",
      userId: input.userId,
      password: await hashPassword(password),
    });
  const signedIn = await fixture.request("/api/auth/sign-in/email", {
    method: "POST",
    body: JSON.stringify({ email: input.email, password }),
  });
  assert.equal(signedIn.status, 200, "synthetic primary sign-in must succeed");
  return enrollFixtureAccountProtection(fixture, mergeCookies(cookie, signedIn), password);
}
