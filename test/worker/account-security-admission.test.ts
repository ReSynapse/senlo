import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context } from "hono";
import type { AppEnv } from "../../src/worker/env.ts";
import type { SecurityActor } from "../../src/worker/account-security.ts";
import {
  admitSecurityOperation,
  chargeVerificationAttempt,
} from "../../src/worker/account-security-admission.ts";
import { SECURITY_NOW_SQL } from "../../src/worker/account-security-clock.ts";
import { createTestD1 } from "../support/d1.ts";
import { createTestApp, mergeCookies } from "../support/app.ts";
import {
  initializeAccountSecurityEnvironment,
  securityBatch,
} from "../../src/worker/account-security.ts";
import { enrollFixtureAccountProtection } from "../support/account-protection.ts";
import { createHmac } from "node:crypto";
import * as contracts from "../../src/core/contracts/account-security.ts";

const generation = "admission-synthetic-generation-1";
const eligibility = { sql: "1", params: [] };
const password = "correct-horse-battery";
type AdmissionState = {
  account_setup: number;
  session_setup: number;
  account_proof: number;
  session_proof: number;
  account_attempts: number;
  session_attempts: number;
};
async function primitive() {
  const f = await createTestD1();
  await initializeAccountSecurityEnvironment(f.db, generation);
  async function actor(userId: string, sessionId: string) {
    await f.db.batch([
      f.db
        .prepare(
          "INSERT INTO user(id,name,email,email_verified,created_at,updated_at) VALUES(?,?,?,1,1,1) ON CONFLICT(id) DO NOTHING",
        )
        .bind(userId, "Synthetic admission", `${userId}@example.test`),
      f.db
        .prepare(
          "INSERT INTO account_security(user_id,required) VALUES(?,1) ON CONFLICT(user_id) DO NOTHING",
        )
        .bind(userId),
      f.db
        .prepare(
          `INSERT INTO session(id,token,user_id,created_at,updated_at,expires_at) VALUES(?,?,?,${SECURITY_NOW_SQL},${SECURITY_NOW_SQL},${SECURITY_NOW_SQL}+3600000)`,
        )
        .bind(sessionId, `synthetic-${sessionId}`, userId),
      f.db
        .prepare(
          `INSERT INTO account_session_protection(session_id,user_id,security_generation,epoch,primary_at,primary_kind) VALUES(?,?,?,0,${SECURITY_NOW_SQL},'password')`,
        )
        .bind(sessionId, userId, generation),
    ]);
    const a: SecurityActor = {
      userId,
      sessionId,
      security: {
        user_id: userId,
        epoch: 0,
        changed_at: 0,
        required: 1,
        operator_blocked: 0,
        factor_replacement_required: 0,
        credential_pending: null,
        passkey_reviewed_at: 0,
      },
      factor: null,
      protection: null,
      generation,
      environmentCurrent: true,
      mandatory: true,
      emailVerified: true,
    };
    const variables: Pick<AppEnv["Variables"], "accountSecurityDB" | "securityWriteScope"> = {
      accountSecurityDB: f.db,
      securityWriteScope: null,
    };
    const c = { var: variables } as unknown as Context<AppEnv>;
    return { a, c, variables };
  }
  const state = (user: string, session: string) =>
    f.db
      .prepare(
        "SELECT u.enrollment_start_tat AS account_setup,p.enrollment_start_tat AS session_setup,u.proof_mint_tat AS account_proof,p.proof_mint_tat AS session_proof,u.attempts AS account_attempts,p.attempts AS session_attempts FROM account_security u JOIN account_session_protection p ON p.user_id=u.user_id WHERE u.user_id=? AND p.session_id=?",
      )
      .bind(user, session)
      .first<AdmissionState>();
  return { ...f, actor, state };
}
const rateLimited = (error: unknown) =>
  Boolean(
    error && typeof error === "object" && "code" in error && error.code === "security_rate_limited",
  );

test("setup GCRA has atomic session/account bursts and independent account namespaces", async (t) => {
  const f = await primitive();
  t.after(f.dispose);
  const one = await f.actor("owner-one", "one"),
    two = await f.actor("owner-one", "two"),
    other = await f.actor("owner-two", "other");
  for (let n = 0; n < 3; n++) await admitSecurityOperation(one.c, one.a, "enrollment", eligibility);
  const before = await f.state("owner-one", "one");
  await assert.rejects(
    admitSecurityOperation(one.c, one.a, "enrollment", eligibility),
    rateLimited,
  );
  assert.deepEqual(
    await f.state("owner-one", "one"),
    before,
    "session denial must not charge account",
  );
  for (let n = 0; n < 3; n++) await admitSecurityOperation(two.c, two.a, "enrollment", eligibility);
  const third = await f.actor("owner-one", "three"),
    snapshot = await f.state("owner-one", "three");
  await assert.rejects(
    admitSecurityOperation(third.c, third.a, "enrollment", eligibility),
    rateLimited,
  );
  assert.deepEqual(
    await f.state("owner-one", "three"),
    snapshot,
    "account denial must not charge session",
  );
  await admitSecurityOperation(other.c, other.a, "enrollment", eligibility);
  assert.ok((await f.state("owner-two", "other"))!.account_setup > 0);
});

test("competing sessions share exactly the account's final setup permit", async (t) => {
  const f = await primitive();
  t.after(f.dispose);
  const one = await f.actor("race-owner", "race-one"),
    two = await f.actor("race-owner", "race-two");
  await f.db
    .prepare(
      `UPDATE account_security SET enrollment_start_tat=${SECURITY_NOW_SQL}+1500000-1000 WHERE user_id=?`,
    )
    .bind(one.a.userId)
    .run();
  const results = await Promise.allSettled(
    [one, two].map(({ c, a }) => admitSecurityOperation(c, a, "enrollment", eligibility)),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.filter((r) => r.status === "rejected" && rateLimited(r.reason)).length, 1);
  const states = await Promise.all([one, two].map(({ a }) => f.state(a.userId, a.sessionId)));
  assert.equal(states.filter((s) => s!.session_setup > 0).length, 1);
});

test("proof quota refusal and verification budget refusal never partially charge", async (t) => {
  const f = await primitive();
  t.after(f.dispose);
  const { c, a } = await f.actor("atomic-owner", "atomic-session");
  await f.db
    .prepare(
      `UPDATE account_session_protection SET proof_mint_tat=${SECURITY_NOW_SQL}+1024000+60000 WHERE session_id=?`,
    )
    .bind(a.sessionId)
    .run();
  const before = await f.state(a.userId, a.sessionId);
  await assert.rejects(admitSecurityOperation(c, a, "proof", eligibility), rateLimited);
  assert.deepEqual(await f.state(a.userId, a.sessionId), before);
  await f.db
    .prepare(
      `UPDATE account_session_protection SET attempts=5,attempts_at=${SECURITY_NOW_SQL} WHERE session_id=?`,
    )
    .bind(a.sessionId)
    .run();
  const attempts = await f.state(a.userId, a.sessionId);
  await assert.rejects(chargeVerificationAttempt(c, a), rateLimited);
  assert.deepEqual(await f.state(a.userId, a.sessionId), attempts);
  await f.db.batch([
    f.db
      .prepare(`UPDATE account_session_protection SET attempts=0 WHERE session_id=?`)
      .bind(a.sessionId),
    f.db
      .prepare(
        `UPDATE account_security SET attempts=10,attempts_at=${SECURITY_NOW_SQL} WHERE user_id=?`,
      )
      .bind(a.userId),
  ]);
  const accountFull = await f.state(a.userId, a.sessionId);
  await assert.rejects(chargeVerificationAttempt(c, a), rateLimited);
  assert.deepEqual(await f.state(a.userId, a.sessionId), accountFull);
});

test("invalid GCRA storage fails closed without refilling or partially charging", async (t) => {
  const f = await primitive();
  t.after(f.dispose);
  const { c, a } = await f.actor("invalid-owner", "invalid-session");
  for (const kind of ["enrollment", "proof"] as const) {
    const column = kind === "enrollment" ? "enrollment_start_tat" : "proof_mint_tat";
    for (const table of ["account_security", "account_session_protection"] as const) {
      const key = table === "account_security" ? "user_id" : "session_id";
      const id = table === "account_security" ? a.userId : a.sessionId;
      for (const value of [
        -1,
        0.5,
        "not-an-integer",
        Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER + 1,
      ]) {
        await f.db.batch([
          f.db.prepare(`UPDATE account_security SET ${column}=0 WHERE user_id=?`).bind(a.userId),
          f.db
            .prepare(`UPDATE account_session_protection SET ${column}=0 WHERE session_id=?`)
            .bind(a.sessionId),
          f.db.prepare(`UPDATE ${table} SET ${column}=? WHERE ${key}=?`).bind(value, id),
        ]);
        const before = await f.state(a.userId, a.sessionId);
        await assert.rejects(admitSecurityOperation(c, a, kind, eligibility), (error: unknown) => {
          assert.ok(error instanceof Error && "code" in error);
          assert.equal(error.code, "account_protection_required");
          assert.equal(error.message, "Account protection is unavailable. Contact the operator.");
          return true;
        });
        assert.deepEqual(await f.state(a.userId, a.sessionId), before);
      }
    }
  }
});

test("admission checks scope but does not consume business proof; proof cleanup is owned and bounded", async (t) => {
  const f = await primitive();
  t.after(f.dispose);
  const { c, a, variables } = await f.actor("cleanup-owner", "cleanup-session"),
    foreign = await f.actor("cleanup-other", "cleanup-other-session");
  let reservations = 0;
  variables.securityWriteScope = {
    predicate: () => eligibility,
    reserve: () => {
      reservations++;
      return [];
    },
  };
  for (const owner of [a, foreign.a])
    for (let n = 0; n < 70; n++)
      await f.db
        .prepare(
          `INSERT INTO account_action_proof(id,session_id,user_id,security_generation,epoch,factor_generation,method,path,body_sha256,expires_at,consumed_by) VALUES(?,?,?,?,0,1,'POST','/api/synthetic',?,${SECURITY_NOW_SQL}-1000,?)`,
        )
        .bind(
          `${owner.userId}-${n}`,
          owner.sessionId,
          owner.userId,
          generation,
          "0".repeat(64),
          "synthetic-old-request",
        )
        .run();
  await f.db
    .prepare(
      `INSERT INTO account_action_proof(id,session_id,user_id,security_generation,epoch,factor_generation,method,path,body_sha256,expires_at,consumed_by) VALUES('live-consumed',?,?,?,0,1,'POST','/api/synthetic',?,${SECURITY_NOW_SQL}+60000,'same-live-request')`,
    )
    .bind(a.sessionId, a.userId, generation, "0".repeat(64))
    .run();
  await admitSecurityOperation(c, a, "proof", eligibility);
  const counts = await f.db
    .prepare(
      "SELECT user_id,count(*) AS n FROM account_action_proof GROUP BY user_id ORDER BY user_id",
    )
    .all<{ user_id: string; n: number }>();
  assert.equal(counts.results.find((r) => r.user_id === a.userId)!.n, 7);
  assert.equal(counts.results.find((r) => r.user_id === foreign.a.userId)!.n, 70);
  assert.ok(
    await f.db.prepare("SELECT id FROM account_action_proof WHERE id='live-consumed'").first(),
  );
  assert.equal(reservations, 0);
  variables.securityWriteScope = {
    predicate: () => ({ sql: "0", params: [] }),
    reserve: () => {
      assert.fail("denied admission must not reserve");
    },
  };
  const before = await f.state(a.userId, a.sessionId);
  await assert.rejects(admitSecurityOperation(c, a, "proof", eligibility));
  assert.deepEqual(await f.state(a.userId, a.sessionId), before);
});

test("unknown admission commits are never retried or recategorized as quota denial", async (t) => {
  for (const committed of [false, true]) {
    const f = await primitive();
    t.after(f.dispose);
    const { c, a, variables } = await f.actor(
      `unknown-${committed}`,
      `unknown-session-${committed}`,
    );
    let batches = 0;
    variables.accountSecurityDB = new Proxy(f.db, {
      get(target, property) {
        if (property === "batch")
          return async (statements: D1PreparedStatement[]) => {
            batches++;
            if (committed) await target.batch(statements);
            throw new Error("synthetic-admission-outcome-unknown");
          };
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(
      admitSecurityOperation(c, a, "enrollment", eligibility),
      /synthetic-admission-outcome-unknown/,
    );
    assert.equal(batches, 1);
    const observed = (await f.state(a.userId, a.sessionId))!;
    assert.equal(observed.account_setup > 0, committed);
    assert.equal(observed.session_setup > 0, committed);
    assert.equal(
      (await f.db.prepare("SELECT count(*) n FROM batch_guard").first<{ n: number }>())!.n,
      0,
    );
  }
});

test("prior quota admission never authorizes a final effect after revocation", async (t) => {
  const f = await primitive();
  t.after(f.dispose);
  const { c, a } = await f.actor("revoked-owner", "revoked-session");
  await admitSecurityOperation(c, a, "enrollment", eligibility);
  const spent = await f.state(a.userId, a.sessionId);
  await f.db
    .prepare("UPDATE account_security SET epoch=epoch+1 WHERE user_id=?")
    .bind(a.userId)
    .run();
  await assert.rejects(
    securityBatch(c, a, [
      f.db.prepare("UPDATE account_security SET required=0 WHERE user_id=?").bind(a.userId),
    ]),
  );
  assert.equal(
    (await f.db
      .prepare("SELECT required FROM account_security WHERE user_id=?")
      .bind(a.userId)
      .first<{ required: number }>())!.required,
    1,
  );
  assert.deepEqual(await f.state(a.userId, a.sessionId), spent);
});

/** The app cases use real password/TOTP ceremonies, not synthetic assurance rows. */
async function appFixture() {
  const app = await createTestApp({ APP_ENV: "staging" });
  await initializeAccountSecurityEnvironment(app.env.DB, app.env.AUTH_SECURITY_GENERATION!);
  const email = "admission-ceremony@example.test";
  const signed = await app.signUp(email);
  const cookie = await app.verifyEmail(email, signed.cookie);
  return { app, cookie };
}
const action = {
  method: "POST",
  path: "/api/account-security/revoke-all",
  bodySha256: "0".repeat(64),
};

test("denied setup generates no new factor material and IP changes cannot reset its quota", async (t) => {
  const { app, cookie } = await appFixture();
  t.after(app.dispose);
  assert.equal(
    (
      await app.request(contracts.verifyAccountPrimary.path, {
        cookie,
        method: "POST",
        body: JSON.stringify({ password }),
      })
    ).status,
    200,
  );
  await app.env.DB.prepare(
    `UPDATE account_session_protection SET enrollment_start_tat=${SECURITY_NOW_SQL}+960000`,
  ).run();
  const original = crypto.subtle.encrypt.bind(crypto.subtle),
    descriptor = Object.getOwnPropertyDescriptor(crypto.subtle, "encrypt");
  let encrypted = 0;
  Object.defineProperty(crypto.subtle, "encrypt", {
    configurable: true,
    value: (...args: Parameters<SubtleCrypto["encrypt"]>) => {
      encrypted++;
      return original(...args);
    },
  });
  try {
    for (const ip of ["192.0.2.1", "192.0.2.2"])
      assert.equal(
        (
          await app.request(contracts.startAccountEnrollment.path, {
            cookie,
            method: "POST",
            body: "{}",
            headers: { "CF-Connecting-IP": ip },
          })
        ).status,
        429,
      );
    assert.equal(encrypted, 0);
    assert.equal(
      (await app.env.DB.prepare("SELECT count(*) n FROM account_factor").first<{ n: number }>())!.n,
      0,
    );
  } finally {
    if (descriptor) Object.defineProperty(crypto.subtle, "encrypt", descriptor);
    else Reflect.deleteProperty(crypto.subtle, "encrypt");
  }
});

// Independent RFC4226 moving-code oracle for a new admitted step.
function codeFor(manualKey: string, counter: number) {
  let bits = 0,
    value = 0;
  const bytes: number[] = [];
  for (const ch of manualKey) {
    value = (value << 5) | "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  const moving = Buffer.alloc(8);
  moving.writeBigUInt64BE(BigInt(counter));
  const hash = createHmac("sha1", Buffer.from(bytes)).update(moving).digest(),
    offset = hash[hash.length - 1]! & 15;
  return ((hash.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6, "0");
}

test("no-code endpoint quota denial creates no proof and charges neither counter", async (t) => {
  const { app, cookie: initial } = await appFixture();
  t.after(app.dispose);
  const cookie = await enrollFixtureAccountProtection(app, initial, password);
  await app.env.DB.prepare(
    `UPDATE account_session_protection SET proof_mint_tat=${SECURITY_NOW_SQL}+1084000`,
  ).run();
  const snapshot = () =>
    app.env.DB.prepare(
      "SELECT u.proof_mint_tat AS account_tat,p.proof_mint_tat AS session_tat,u.attempts AS account_attempts,p.attempts AS session_attempts,p.factor_at AS factor_at,(SELECT count(*) FROM account_action_proof) AS proofs,(SELECT count(*) FROM session) AS sessions FROM account_security u JOIN account_session_protection p ON p.user_id=u.user_id",
    ).first<{
      account_tat: number;
      session_tat: number;
      account_attempts: number;
      session_attempts: number;
      factor_at: number;
      proofs: number;
      sessions: number;
    }>();
  const before = await snapshot();
  for (const ip of ["192.0.2.11", "192.0.2.12"]) {
    const response = await app.request(contracts.authorizeAccountAction.path, {
      cookie,
      method: "POST",
      body: JSON.stringify(action),
      headers: { "CF-Connecting-IP": ip },
    });
    assert.equal(response.status, 429);
    const body = (await response.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, "security_rate_limited");
    assert.match(body.error.message, /^Too many action approvals\. Try again in \d+ seconds\.$/);
    assert.equal(contracts.authorizeAccountAction.response.safeParse(body).success, false);
    assert.deepEqual(await snapshot(), before);
  }
  assert.equal(
    (await app.request("/api/me", { cookie })).status,
    200,
    "quota denial does not revoke existing assurance",
  );
});

test("code-bearing challenge mint binds the rotated session and preserves quota debt", async (t) => {
  const { app, cookie: initial } = await appFixture();
  t.after(app.dispose);
  assert.equal(
    (
      await app.request(contracts.verifyAccountPrimary.path, {
        cookie: initial,
        method: "POST",
        body: JSON.stringify({ password }),
      })
    ).status,
    200,
  );
  const started = await app.request(contracts.startAccountEnrollment.path, {
    cookie: initial,
    method: "POST",
    body: "{}",
  });
  assert.equal(started.status, 200);
  const setup = contracts.startAccountEnrollment.response.parse(await started.json());
  const setupStep = Math.floor(Date.now() / 30000);
  const confirmed = await app.request(contracts.confirmAccountEnrollment.path, {
    cookie: initial,
    method: "POST",
    body: JSON.stringify({
      enrollmentId: setup.enrollmentId,
      code: codeFor(setup.manualKey, setupStep),
      recoverySaved: true,
    }),
  });
  assert.equal(confirmed.status, 200);
  const enrolled = (await app.env.DB.prepare(
    "SELECT enrollment_start_tat FROM account_session_protection",
  ).first<{ enrollment_start_tat: number }>())!;
  assert.ok(
    enrolled.enrollment_start_tat > 0,
    "enrollment rotation carries its setup admission debt",
  );
  const signedIn = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    body: JSON.stringify({ email: "admission-ceremony@example.test", password }),
  });
  assert.equal(signedIn.status, 200);
  const bootstrap = mergeCookies("", signedIn);
  const status = await app.request(contracts.getAccountSecurity.path, { cookie: bootstrap });
  assert.equal(
    contracts.accountSecurityStatus.parse(await status.json()).state,
    "challenge-required",
  );
  assert.equal((await app.request("/api/me", { cookie: bootstrap })).status, 403);
  const selected = (await app.env.DB.prepare(
    "SELECT session_id FROM account_session_protection WHERE factor_at IS NULL",
  ).first<{ session_id: string }>())!;
  await app.env.DB.prepare(
    `UPDATE account_session_protection SET enrollment_start_tat=${SECURITY_NOW_SQL}+450000,proof_mint_tat=${SECURITY_NOW_SQL}+5000,attempts=1,attempts_at=${SECURITY_NOW_SQL} WHERE session_id=?`,
  )
    .bind(selected.session_id)
    .run();
  const before = (await app.env.DB.prepare(
    "SELECT p.enrollment_start_tat,p.proof_mint_tat,p.attempts,p.attempts_at,u.attempts AS account_attempts FROM account_session_protection p JOIN account_security u ON u.user_id=p.user_id WHERE p.session_id=?",
  )
    .bind(selected.session_id)
    .first<{
      enrollment_start_tat: number;
      proof_mint_tat: number;
      attempts: number;
      attempts_at: number;
      account_attempts: number;
    }>())!;
  const minted = await app.request(contracts.authorizeAccountAction.path, {
    cookie: bootstrap,
    method: "POST",
    body: JSON.stringify({
      ...action,
      code: codeFor(setup.manualKey, Math.max(setupStep + 1, Math.floor(Date.now() / 30000))),
    }),
  });
  assert.equal(minted.status, 200);
  const proof = contracts.authorizeAccountAction.response.parse(await minted.json());
  const promoted = mergeCookies(bootstrap, minted);
  const current = (await app.env.DB.prepare(
    "SELECT q.session_id,p.enrollment_start_tat,p.proof_mint_tat,p.attempts,p.attempts_at,u.attempts AS account_attempts,p.primary_kind FROM account_action_proof q JOIN account_session_protection p ON p.session_id=q.session_id JOIN account_security u ON u.user_id=p.user_id WHERE q.id=?",
  )
    .bind(proof.proofId)
    .first<{
      session_id: string;
      enrollment_start_tat: number;
      proof_mint_tat: number;
      attempts: number;
      attempts_at: number;
      account_attempts: number;
      primary_kind: string;
    }>())!;
  assert.notEqual(current.session_id, selected.session_id);
  assert.equal(current.enrollment_start_tat, before.enrollment_start_tat);
  assert.equal(
    current.proof_mint_tat,
    before.proof_mint_tat + 500,
    "one mint charge follows the session rotation",
  );
  assert.equal(current.attempts, before.attempts + 1);
  assert.equal(current.attempts_at, before.attempts_at);
  assert.equal(current.account_attempts, before.account_attempts + 1);
  assert.equal(current.primary_kind, "password");
  assert.equal(
    await app.env.DB.prepare("SELECT id FROM session WHERE id=?").bind(selected.session_id).first(),
    null,
  );
  assert.equal((await app.request("/api/me", { cookie: bootstrap })).status, 401);
  assert.equal((await app.request("/api/me", { cookie: promoted })).status, 200);
});
