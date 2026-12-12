import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { initializeAccountSecurityEnvironment } from "../../src/worker/account-security.ts";
import { SECURITY_NOW_SQL } from "../../src/worker/account-security-clock.ts";

const password = "correct-horse-battery";

// Independent RFC4226 oracle. Synthetic keys/codes remain only in this process.
function movingCode(manualKey: string, counter: number) {
  let bits = 0,
    value = 0;
  const bytes: number[] = [];
  for (const character of manualKey) {
    const digit = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(character);
    assert.ok(digit >= 0);
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  const moving = Buffer.alloc(8);
  moving.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", Buffer.from(bytes)).update(moving).digest();
  const offset = digest[digest.length - 1]! & 15;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, "0");
}
function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

for (const newPrimary of [true]) {
  test(`offline recovery globally refuses old TOTP from ${newPrimary ? "a fresh password session" : "the recovering session"}`, async (context) => {
    const app = await createTestApp({ APP_ENV: "staging" });
    context.after(app.dispose);
    await initializeAccountSecurityEnvironment(app.env.DB, app.env.AUTH_SECURITY_GENERATION!);
    const email = `replacement-${newPrimary ? "fresh" : "same"}@example.test`;
    const signed = await app.signUp(email);
    let cookie = await app.verifyEmail(email, signed.cookie);
    const post = (path: string, body: unknown, credential = cookie) =>
      app.request(path, { cookie: credential, method: "POST", body: JSON.stringify(body) });
    assert.equal((await post("/api/account-security/primary", { password })).status, 200);
    const started = await post("/api/account-security/enrollment", {});
    assert.equal(started.status, 200);
    const setup = (await started.json()) as {
      enrollmentId: string;
      manualKey: string;
      recoveryCodes: string[];
    };
    assert.equal(typeof setup.manualKey, "string");
    assert.equal(setup.recoveryCodes.length, 10);
    const clock = (await app.env.DB.prepare(
      `SELECT CAST(${SECURITY_NOW_SQL}/30000 AS INTEGER) AS step`,
    ).first<{ step: number }>())!;
    const confirmed = await post("/api/account-security/enrollment/verify", {
      enrollmentId: setup.enrollmentId,
      code: movingCode(setup.manualKey, clock.step),
      recoverySaved: true,
    });
    assert.equal(confirmed.status, 200);
    cookie = mergeCookies(cookie, confirmed);
    assert.equal((await app.request("/api/me", { cookie })).status, 200);
    const recovered = await post("/api/account-security/recover", {
      code: setup.recoveryCodes[0]!,
    });
    assert.equal(recovered.status, 200);
    cookie = mergeCookies(cookie, recovered);
    const recoveryState = (await recovered.json()) as { state: string; repairReady: boolean };
    assert.equal(recoveryState.state, "recovery-required");
    assert.equal(recoveryState.repairReady, true);
    assert.equal((await app.request("/api/me", { cookie })).status, 403);
    if (newPrimary) {
      const login = await app.request("/api/auth/sign-in/email", {
        method: "POST",
        body: JSON.stringify({ email, password }),
      });
      assert.equal(login.status, 200);
      cookie = mergeCookies("", login);
      assert.equal((await app.request("/api/me", { cookie })).status, 403);
      const state = await app.request("/api/account-security", { cookie });
      const current = (await state.json()) as {
        state: string;
        repairReady: boolean;
        operatorRecoveryRequired: boolean;
      };
      assert.equal(current.state, "recovery-required");
      assert.equal(current.repairReady, false);
      assert.equal(current.operatorRecoveryRequired, false);
      assert.equal(
        (await post("/api/account-security/enrollment", {})).status,
        403,
        "password primary alone cannot replace the factor",
      );
    }
    const source = (await app.env.DB.prepare(
      `SELECT f.generation,f.last_step,CAST(${SECURITY_NOW_SQL}/30000 AS INTEGER) AS current_step FROM account_factor f`,
    ).first<{ generation: number; last_step: number; current_step: number }>())!;
    const step = Math.max(source.current_step, source.last_step + 1);
    assert.ok(step > source.last_step);
    assert.ok(step >= source.current_step - 1 && step <= source.current_step + 1);
    const snapshot = async () => {
      const rows = await app.env.DB.batch([
        app.env.DB.prepare("SELECT generation,last_step FROM account_factor"),
        app.env.DB.prepare("SELECT count(*) AS n FROM session"),
        app.env.DB.prepare("SELECT count(*) AS n FROM account_action_proof"),
        app.env.DB.prepare(
          "SELECT count(*) AS n FROM account_session_protection p JOIN account_security u ON u.user_id=p.user_id WHERE p.epoch=u.epoch AND p.factor_at IS NOT NULL AND p.recovery_until IS NULL",
        ),
      ]);
      return digest(rows.map((row) => row.results));
    };
    const before = await snapshot();
    const verified = await post("/api/account-security/verify", {
      code: movingCode(setup.manualKey, step),
    });
    context.diagnostic(
      JSON.stringify({
        scenario: newPrimary ? "fresh-password" : "same-session",
        recoveryStatus: recovered.status,
        oldFactorVerificationStatus: verified.status,
        unusedMovingStepWithinWindow: true,
      }),
    );
    assert.ok(
      [403, 409].includes(verified.status),
      "old factor must not end replacement-required recovery",
    );
    assert.equal(
      (await app.request("/api/me", { cookie: mergeCookies(cookie, verified) })).status,
      403,
    );
    assert.equal(
      await snapshot(),
      before,
      "denied old-factor verification cannot consume a step, promote a session or mint a proof",
    );
    for (const code of [undefined, movingCode(setup.manualKey, step)]) {
      const minted = await post("/api/account-security/step-up", {
        method: "POST",
        path: "/api/account-security/revoke-all",
        bodySha256: "0".repeat(64),
        ...(code ? { code } : {}),
      });
      assert.ok(
        [403, 409].includes(minted.status),
        "old factor cannot authorize code or no-code mint during repair",
      );
      assert.equal(await snapshot(), before);
    }
    const serialized = JSON.stringify(app.logs);
    assert.equal(serialized.includes(setup.manualKey), false);
    assert.equal(serialized.includes(setup.recoveryCodes[0]!), false);
  });
}

type SetupMaterial = { enrollmentId: string; manualKey: string; recoveryCodes: string[] };
async function enrolledFixture(context: import("node:test").TestContext, suffix: string) {
  const app = await createTestApp({ APP_ENV: "staging" });
  context.after(app.dispose);
  await initializeAccountSecurityEnvironment(app.env.DB, app.env.AUTH_SECURITY_GENERATION!);
  const email = `replacement-${suffix}@example.test`;
  const signed = await app.signUp(email);
  let cookie = await app.verifyEmail(email, signed.cookie);
  const post = (path: string, body: unknown, headers?: Record<string, string>) =>
    app.request(path, { cookie, method: "POST", body: JSON.stringify(body), headers });
  const status = async () => {
    const response = await app.request("/api/account-security", { cookie });
    assert.equal(response.status, 200);
    return (await response.json()) as {
      state: string;
      repairReady: boolean;
      primaryReady: boolean;
      operatorRecoveryRequired: boolean;
    };
  };
  const sessionId = async () => {
    const response = await app.request("/api/auth/get-session", { cookie });
    assert.equal(response.status, 200);
    const current = (await response.json()) as { session: { id: string } };
    assert.equal(typeof current.session.id, "string");
    return current.session.id;
  };
  const confirm = async (setup: SetupMaterial) => {
    const row = (await app.env.DB.prepare(
      `SELECT CAST(${SECURITY_NOW_SQL}/30000 AS INTEGER) AS step`,
    ).first<{ step: number }>())!;
    const response = await post("/api/account-security/enrollment/verify", {
      enrollmentId: setup.enrollmentId,
      code: movingCode(setup.manualKey, row.step),
      recoverySaved: true,
    });
    if (response.ok) cookie = mergeCookies(cookie, response);
    return response;
  };
  assert.equal((await post("/api/account-security/primary", { password })).status, 200);
  const started = await post("/api/account-security/enrollment", {});
  assert.equal(started.status, 200);
  const original = (await started.json()) as SetupMaterial;
  assert.equal((await confirm(original)).status, 200);
  const originalCookie = cookie;
  const recover = async (index: number) => {
    const response = await post("/api/account-security/recover", {
      code: original.recoveryCodes[index]!,
    });
    if (response.ok) cookie = mergeCookies(cookie, response);
    return response;
  };
  const login = async () => {
    const response = await app.request("/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    assert.equal(response.status, 200);
    cookie = mergeCookies("", response);
    return response;
  };
  const debt = async () =>
    app.env.DB.prepare(
      "SELECT p.attempts_at,p.attempts,p.enrollment_start_tat,p.proof_mint_tat,u.attempts AS account_attempts,u.enrollment_start_tat AS account_enrollment_start_tat,u.proof_mint_tat AS account_proof_mint_tat,u.factor_replacement_required FROM account_session_protection p JOIN account_security u ON u.user_id=p.user_id WHERE p.session_id=?",
    )
      .bind(await sessionId())
      .first<{
        attempts_at: number;
        attempts: number;
        enrollment_start_tat: number;
        proof_mint_tat: number;
        account_attempts: number;
        account_enrollment_start_tat: number;
        account_proof_mint_tat: number;
        factor_replacement_required: number;
      }>();
  return {
    app,
    original,
    originalCookie,
    post,
    status,
    sessionId,
    confirm,
    recover,
    login,
    debt,
    cookie: () => cookie,
  };
}

test("recovery invalidates prior setup and only granted replacement clears the marker with debt retained", async (context) => {
  const f = await enrolledFixture(context, "complete");
  const setupBody = "{}";
  const proofResponse = await f.post("/api/account-security/step-up", {
    method: "POST",
    path: "/api/account-security/enrollment",
    bodySha256: createHash("sha256").update(setupBody).digest("hex"),
  });
  assert.equal(proofResponse.status, 200);
  const proof = (await proofResponse.json()) as { proofId: string };
  const oldPendingResponse = await f.post(
    "/api/account-security/enrollment",
    {},
    { "X-Senlo-Action-Proof": proof.proofId },
  );
  assert.equal(oldPendingResponse.status, 200);
  const oldPending = (await oldPendingResponse.json()) as SetupMaterial;
  assert.equal((await f.recover(0)).status, 200);
  const pending = (await f.app.env.DB.prepare(
    "SELECT pending_id,pending_session_id,pending_secret,pending_recovery_codes,pending_expires_at FROM account_factor",
  ).first<Record<string, unknown>>())!;
  assert.equal(
    Object.values(pending).every((value) => value === null),
    true,
    "recovery clears every pending setup field",
  );
  const initialMarker = (await f.debt())!;
  assert.equal(initialMarker.factor_replacement_required, 1);
  assert.equal(
    (await f.confirm(oldPending)).status,
    409,
    "setup created before recovery cannot finish",
  );
  assert.equal((await f.status()).repairReady, true);
  const started = await f.post("/api/account-security/enrollment", {});
  assert.equal(started.status, 200);
  const replacement = (await started.json()) as SetupMaterial;
  assert.equal(replacement.manualKey === f.original.manualKey, false);
  const before = (await f.debt())!;
  const generation = (await f.app.env.DB.prepare("SELECT generation FROM account_factor").first<{
    generation: number;
  }>())!.generation;
  const confirmed = await f.confirm(replacement);
  assert.equal(confirmed.status, 200);
  const state = (await confirmed.json()) as { state: string; repairReady: boolean };
  assert.equal(state.state, "assured");
  assert.equal(state.repairReady, false);
  const after = (await f.debt())!;
  assert.equal(after.factor_replacement_required, 0);
  assert.equal(after.enrollment_start_tat, before.enrollment_start_tat);
  assert.equal(after.proof_mint_tat, before.proof_mint_tat);
  assert.equal(after.account_enrollment_start_tat, before.account_enrollment_start_tat);
  assert.equal(after.account_proof_mint_tat, before.account_proof_mint_tat);
  assert.equal(after.attempts, before.attempts + 1);
  assert.equal(after.account_attempts, before.account_attempts + 1);
  assert.equal(
    (await f.app.env.DB.prepare("SELECT generation FROM account_factor").first<{
      generation: number;
    }>())!.generation,
    generation + 1,
  );
  assert.equal((await f.app.request("/api/me", { cookie: f.cookie() })).status, 200);
  assert.equal((await f.app.request("/api/me", { cookie: f.originalCookie })).status, 401);
  const logs = JSON.stringify(f.app.logs);
  for (const secret of [
    f.original.manualKey,
    ...f.original.recoveryCodes,
    oldPending.manualKey,
    replacement.manualKey,
    ...replacement.recoveryCodes,
  ])
    assert.equal(logs.includes(secret), false);
});

test("voluntary replacement binds exact bounded JSON bytes before parsing", async (context) => {
  const f = await enrolledFixture(context, "exact-body");
  const path = "/api/account-security/enrollment";
  const mint = async (body: string) => {
    const response = await f.post("/api/account-security/step-up", {
      method: "POST",
      path,
      bodySha256: createHash("sha256").update(body).digest("hex"),
    });
    assert.equal(response.status, 200);
    return ((await response.json()) as { proofId: string }).proofId;
  };
  const snapshot = async () => {
    const rows = await f.app.env.DB.batch([
      f.app.env.DB.prepare(
        "SELECT pending_id,pending_session_id,pending_secret,pending_recovery_codes,pending_expires_at FROM account_factor",
      ),
      f.app.env.DB.prepare(
        "SELECT enrollment_start_tat,proof_mint_tat,attempts,attempts_at FROM account_security",
      ),
      f.app.env.DB.prepare(
        "SELECT enrollment_start_tat,proof_mint_tat,attempts,attempts_at FROM account_session_protection",
      ),
      f.app.env.DB.prepare("SELECT id,consumed_by FROM account_action_proof ORDER BY id"),
    ]);
    return digest(rows.map((row) => row.results));
  };
  const exactBody = " \n{ }\t";
  const mismatchedProof = await mint("{}");
  const beforeMismatch = await snapshot();
  const mismatch = await f.app.request(path, {
    cookie: f.cookie(),
    method: "POST",
    body: exactBody,
    headers: { "X-Senlo-Action-Proof": mismatchedProof },
  });
  assert.equal(mismatch.status, 403);
  assert.equal(
    ((await mismatch.json()) as { error: { code: string } }).error.code,
    "action_proof_required",
  );
  assert.equal(
    await snapshot(),
    beforeMismatch,
    "different raw bytes cannot change pending material, charge quota, or consume the proof",
  );
  const matchingProof = await mint(exactBody);
  const accepted = await f.app.request(path, {
    cookie: f.cookie(),
    method: "POST",
    body: exactBody,
    headers: { "X-Senlo-Action-Proof": matchingProof },
  });
  assert.equal(accepted.status, 200);
  const setup = (await accepted.json()) as SetupMaterial;
  assert.equal(typeof setup.enrollmentId, "string");
  assert.equal(setup.recoveryCodes.length, 10);
  const used = (await f.app.env.DB.prepare(
    "SELECT consumed_by FROM account_action_proof WHERE id=?",
  )
    .bind(matchingProof)
    .first<{ consumed_by: string | null }>())!;
  assert.equal(typeof used.consumed_by, "string");
  const oversizedBody = " ".repeat(8191) + "{}";
  assert.equal(Buffer.byteLength(oversizedBody), 8193);
  const oversizedProof = await mint(oversizedBody);
  const beforeOversized = await snapshot();
  const oversized = await f.app.request(path, {
    cookie: f.cookie(),
    method: "POST",
    body: oversizedBody,
    headers: { "X-Senlo-Action-Proof": oversizedProof },
  });
  assert.equal(oversized.status, 413);
  assert.equal(
    await snapshot(),
    beforeOversized,
    "oversize rejection leaves existing pending material and security debt unchanged",
  );
  const logs = JSON.stringify(f.app.logs);
  for (const secret of [setup.manualKey, ...setup.recoveryCodes])
    assert.equal(logs.includes(secret), false);
});

test("primary renewal preserves repair expiry and a new session needs an unused recovery code", async (context) => {
  const f = await enrolledFixture(context, "resume");
  assert.equal((await f.recover(0)).status, 200);
  const grantedSession = await f.sessionId();
  const deadline = (await f.app.env.DB.prepare(
    "SELECT recovery_until FROM account_session_protection WHERE session_id=?",
  )
    .bind(grantedSession)
    .first<{ recovery_until: number }>())!.recovery_until;
  assert.equal((await f.post("/api/account-security/primary", { password })).status, 200);
  assert.equal(
    (await f.app.env.DB.prepare(
      "SELECT recovery_until FROM account_session_protection WHERE session_id=?",
    )
      .bind(grantedSession)
      .first<{ recovery_until: number }>())!.recovery_until,
    deadline,
  );
  await f.login();
  assert.equal((await f.status()).state, "recovery-required");
  assert.equal((await f.status()).repairReady, false);
  assert.equal((await f.post("/api/account-security/enrollment", {})).status, 403);
  const epoch = (await f.app.env.DB.prepare("SELECT epoch FROM account_security").first<{
    epoch: number;
  }>())!.epoch;
  assert.equal((await f.recover(0)).status, 409, "consumed code cannot issue a new repair grant");
  assert.equal((await f.status()).repairReady, false);
  assert.equal(
    (await f.app.env.DB.prepare("SELECT epoch FROM account_security").first<{ epoch: number }>())!
      .epoch,
    epoch,
  );
  assert.equal((await f.recover(1)).status, 200);
  const state = await f.status();
  assert.equal(state.state, "recovery-required");
  assert.equal(state.repairReady, true);
  assert.equal(
    (await f.app.env.DB.prepare("SELECT epoch FROM account_security").first<{ epoch: number }>())!
      .epoch,
    epoch + 1,
  );
  assert.equal(
    await f.app.env.DB.prepare("SELECT id FROM session WHERE id=?").bind(grantedSession).first(),
    null,
  );
  assert.equal((await f.app.request("/api/me", { cookie: f.cookie() })).status, 403);
});

for (const grant of ["expired"] as const) {
  test(`${grant} repair grant cannot become password-only setup`, async (context) => {
    const f = await enrolledFixture(context, grant);
    assert.equal((await f.recover(0)).status, 200);
    const id = await f.sessionId();
    await f.app.env.DB.prepare(
      `UPDATE account_session_protection SET recovery_until=${grant === "expired" ? `${SECURITY_NOW_SQL}-1` : "NULL"} WHERE session_id=?`,
    )
      .bind(id)
      .run();
    assert.equal((await f.status()).repairReady, false);
    assert.equal((await f.post("/api/account-security/primary", { password })).status, 200);
    assert.equal((await f.status()).repairReady, false);
    assert.equal((await f.post("/api/account-security/enrollment", {})).status, 403);
    assert.equal((await f.debt())!.factor_replacement_required, 1);
    assert.equal(
      (await f.recover(1)).status,
      200,
      "only an explicitly consumed unused code can resume repair",
    );
    assert.equal((await f.status()).repairReady, true);
  });
}

test("a marker on an otherwise live assured session independently closes business and agent authority", async (context) => {
  const f = await enrolledFixture(context, "live-marker");
  const id = await f.sessionId();
  const { eligibleAgentSession } = await import("../../src/worker/account-security-auth.ts");
  const c = { env: f.app.env } as import("hono").Context<import("../../src/worker/env.ts").AppEnv>;
  const owner = (await f.app.env.DB.prepare("SELECT user_id FROM session WHERE id=?")
    .bind(id)
    .first<{ user_id: string }>())!.user_id;
  assert.equal(await eligibleAgentSession(c, owner, id), true);
  await f.app.env.DB.prepare(
    "UPDATE account_security SET factor_replacement_required=1 WHERE user_id=?",
  )
    .bind(owner)
    .run();
  assert.equal(
    await eligibleAgentSession(c, owner, id),
    false,
    "live database marker dominates an otherwise valid agent session",
  );
  const state = await f.status();
  assert.equal(state.state, "recovery-required");
  assert.equal(state.repairReady, false);
  assert.equal((await f.app.request("/api/me", { cookie: f.cookie() })).status, 403);
  assert.equal(
    (
      await f.post("/api/mail/drafts", {
        requestId: crypto.randomUUID(),
        mailboxId: "synthetic-not-owned",
        subject: "blocked",
        text: "blocked",
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await f.post("/api/account-security/step-up", {
        method: "POST",
        path: "/api/account-security/revoke-all",
        bodySha256: "0".repeat(64),
      })
    ).status,
    403,
  );
  assert.equal((await f.post("/api/account-security/enrollment", {})).status, 403);
});

function heldConfirmation(
  db: D1Database,
  match = /UPDATE account_factor SET security_generation=/i,
) {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const originals = new WeakMap<object, D1PreparedStatement>(),
    queries = new WeakMap<object, string>();
  let holds = 0;
  const statement = (target: D1PreparedStatement, query: string): D1PreparedStatement => {
    const wrapped = new Proxy(target, {
      get(value, key) {
        if (key === "bind")
          return (...values: unknown[]) => statement(value.bind(...values), query);
        const member: unknown = Reflect.get(value, key);
        return typeof member === "function" ? member.bind(value) : member;
      },
    });
    originals.set(wrapped, target);
    queries.set(wrapped, query);
    return wrapped;
  };
  const wrapped = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (query: string) => statement(target.prepare(query), query);
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          if (holds === 0 && statements.some((value) => match.test(queries.get(value) ?? ""))) {
            holds++;
            entered.resolve();
            await release.promise;
          }
          return target.batch(statements.map((value) => originals.get(value) ?? value));
        };
      const member: unknown = Reflect.get(target, key);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  return {
    db: wrapped,
    entered: entered.promise,
    release: () => release.resolve(),
    holds: () => holds,
  };
}

test("held replacement start rechecks repair grant before publishing pending material and retains admission debt", async (context) => {
  const f = await enrolledFixture(context, "held-start-grant");
  assert.equal((await f.recover(0)).status, 200);
  const raw = f.app.env.DB;
  const id = await f.sessionId();
  const beforeDebt = (await f.debt())!;
  const factor = async () =>
    digest(
      (
        await raw
          .prepare(
            "SELECT secret,recovery_codes,last_step,generation,pending_id,pending_session_id,pending_secret,pending_recovery_codes,pending_expires_at FROM account_factor",
          )
          .all()
      ).results,
    );
  const beforeFactor = await factor();
  const held = heldConfirmation(
    raw,
    /INSERT INTO account_factor\(user_id,security_generation,pending_id,/i,
  );
  let pending: Promise<Response> | undefined;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let admittedDebt: Awaited<ReturnType<typeof f.debt>> | undefined;
  try {
    f.app.env.DB = held.db;
    pending = f.post("/api/account-security/enrollment", {});
    await Promise.race([
      held.entered,
      new Promise<never>((_, reject) => {
        holdTimer = setTimeout(
          () => reject(new Error("final replacement-start SQL checkpoint not reached")),
          10_000,
        );
      }),
      pending.then((response) => {
        throw new Error(`Replacement start settled before held final batch: ${response.status}`);
      }),
    ]);
    admittedDebt = await f.debt();
    assert.ok(admittedDebt);
    assert.ok(admittedDebt.enrollment_start_tat > beforeDebt.enrollment_start_tat);
    assert.ok(admittedDebt.account_enrollment_start_tat > beforeDebt.account_enrollment_start_tat);
    assert.equal(admittedDebt.attempts, beforeDebt.attempts);
    assert.equal(admittedDebt.account_attempts, beforeDebt.account_attempts);
    assert.equal(
      await factor(),
      beforeFactor,
      "encrypted setup has not been published before its final transaction",
    );
    await raw
      .prepare(
        `UPDATE account_session_protection SET recovery_until=${SECURITY_NOW_SQL}-1 WHERE session_id=?`,
      )
      .bind(id)
      .run();
    held.release();
    const refused = await pending;
    assert.equal(refused.status, 409);
    const body = (await refused.json()) as Record<string, unknown>;
    for (const key of ["enrollmentId", "totpUri", "manualKey", "recoveryCodes"])
      assert.equal(key in body, false);
    assert.equal(held.holds(), 1);
  } finally {
    if (holdTimer !== undefined) clearTimeout(holdTimer);
    held.release();
    await pending?.catch(() => undefined);
    f.app.env.DB = raw;
  }
  assert.equal(await factor(), beforeFactor);
  const afterDebt = (await f.debt())!;
  assert.ok(admittedDebt);
  assert.equal(afterDebt.enrollment_start_tat, admittedDebt.enrollment_start_tat);
  assert.equal(afterDebt.account_enrollment_start_tat, admittedDebt.account_enrollment_start_tat);
  assert.equal(afterDebt.proof_mint_tat, beforeDebt.proof_mint_tat);
  assert.equal(afterDebt.account_proof_mint_tat, beforeDebt.account_proof_mint_tat);
  assert.equal(afterDebt.attempts, beforeDebt.attempts);
  assert.equal(afterDebt.account_attempts, beforeDebt.account_attempts);
  assert.equal(afterDebt.factor_replacement_required, 1);
  assert.equal((await f.status()).repairReady, false);
  assert.equal((await f.app.request("/api/me", { cookie: f.cookie() })).status, 403);
});

for (const change of ["epoch", "grant-expiry", "factor-generation"] as const) {
  test(`held replacement confirmation rechecks ${change} before clearing or promoting`, async (context) => {
    const f = await enrolledFixture(context, `held-${change}`);
    assert.equal((await f.recover(0)).status, 200);
    const started = await f.post("/api/account-security/enrollment", {});
    assert.equal(started.status, 200);
    const setup = (await started.json()) as SetupMaterial;
    const factor = async () =>
      digest(
        (
          await f.app.env.DB.prepare(
            "SELECT secret,recovery_codes,last_step,generation,pending_id,pending_session_id,pending_secret,pending_recovery_codes,pending_expires_at FROM account_factor",
          ).all()
        ).results,
      );
    const before = await factor(),
      id = await f.sessionId(),
      raw = f.app.env.DB,
      held = heldConfirmation(raw);
    let expectedFactor = before;
    let pending: Promise<Response> | undefined;
    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      f.app.env.DB = held.db;
      pending = f.confirm(setup);
      await Promise.race([
        held.entered,
        new Promise<never>((_, reject) => {
          holdTimer = setTimeout(
            () => reject(new Error("final replacement SQL checkpoint not reached")),
            10_000,
          );
        }),
        pending.then((response) => {
          throw new Error(`Confirmation settled before held final batch: ${response.status}`);
        }),
      ]);
      if (change === "epoch") await raw.prepare("UPDATE account_security SET epoch=epoch+1").run();
      else if (change === "grant-expiry")
        await raw
          .prepare(
            `UPDATE account_session_protection SET recovery_until=${SECURITY_NOW_SQL}-1 WHERE session_id=?`,
          )
          .bind(id)
          .run();
      else {
        await raw.prepare("UPDATE account_factor SET generation=generation+1").run();
        expectedFactor = await factor();
        assert.notEqual(
          expectedFactor,
          before,
          "the independent mutation changes exactly the authority generation",
        );
      }
      held.release();
      const refused = await pending;
      assert.equal(refused.status, 409);
      assert.equal(held.holds(), 1);
    } finally {
      if (holdTimer !== undefined) clearTimeout(holdTimer);
      held.release();
      await pending?.catch(() => undefined);
      f.app.env.DB = raw;
    }
    assert.equal(
      await factor(),
      expectedFactor,
      "held refusal adds no changes to the independently mutated factor state",
    );
    const marker = (await raw
      .prepare("SELECT factor_replacement_required FROM account_security")
      .first<{ factor_replacement_required: number }>())!.factor_replacement_required;
    assert.equal(marker, 1, "the operation cannot clear the replacement marker");
    assert.equal(
      (await raw.prepare("SELECT count(*) AS n FROM session").first<{ n: number }>())!.n,
      1,
      "an uncommitted candidate session is removed",
    );
    assert.equal(
      (await raw
        .prepare("SELECT count(*) AS n FROM account_session_protection WHERE factor_at IS NOT NULL")
        .first<{ n: number }>())!.n,
      0,
    );
    assert.equal((await f.app.request("/api/me", { cookie: f.cookie() })).status, 403);
  });
}
