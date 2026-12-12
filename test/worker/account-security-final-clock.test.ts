import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { createTestApp, mergeCookies } from "../support/app.ts";
import {
  accountSecurityStatus,
  authorizeAccountAction,
  confirmAccountEnrollment,
  recoverAccountFactor,
  regenerateAccountRecoveryCodes,
  startAccountEnrollment,
  verifyAccountFactor,
  verifyAccountPrimary,
} from "../../src/core/contracts/account-security.ts";
import { initializeAccountSecurityEnvironment } from "../../src/worker/account-security.ts";
import { SECURITY_NOW_SQL } from "../../src/worker/account-security-clock.ts";

type Fixture = Awaited<ReturnType<typeof createTestApp>>;
const password = "correct-horse-battery";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Independent RFC4226 oracle; synthetic setup material remains in memory. */
function codeAt(key: string, step: number) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes: number[] = [];
  let bits = 0,
    value = 0;
  for (const character of key) {
    const digit = alphabet.indexOf(character);
    assert.ok(digit >= 0, "synthetic setup must use standard base32");
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 255);
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hashed = createHmac("sha1", Buffer.from(bytes)).update(counter).digest();
  const offset = hashed[hashed.length - 1]! & 15;
  return ((hashed.readUInt32BE(offset) & 0x7fffffff) % 1000000).toString().padStart(6, "0");
}
async function clock(db: D1Database) {
  const row = await db.prepare(`SELECT ${SECURITY_NOW_SQL} AS now`).first<{ now: number }>();
  assert.ok(row);
  return row.now;
}
async function post(
  f: Fixture,
  cookie: string,
  path: string,
  body: unknown,
  headers?: HeadersInit,
) {
  return f.request(path, { cookie, method: "POST", body: JSON.stringify(body), headers });
}
async function setup(email: string) {
  const f = await createTestApp({ APP_ENV: "staging" });
  try {
    await initializeAccountSecurityEnvironment(f.env.DB, f.env.AUTH_SECURITY_GENERATION!);
    const created = await f.signUp(email, "Synthetic final clock");
    let cookie = await f.verifyEmail(email, created.cookie);
    const primary = await post(f, cookie, verifyAccountPrimary.path, { password });
    assert.equal(primary.status, 200, "synthetic fresh primary must succeed");
    cookie = mergeCookies(cookie, primary);
    const response = await post(f, cookie, startAccountEnrollment.path, {});
    assert.equal(response.status, 200, "synthetic setup must start");
    const parsed = startAccountEnrollment.response.safeParse(await response.json());
    assert.ok(parsed.success, "synthetic setup must match its contract");
    return { f, cookie, enrollment: parsed.data, email };
  } catch (error) {
    await f.dispose();
    throw error;
  }
}
type Setup = Awaited<ReturnType<typeof setup>>;
async function enroll(s: Setup) {
  const now = await clock(s.f.env.DB);
  const response = await post(s.f, s.cookie, confirmAccountEnrollment.path, {
    enrollmentId: s.enrollment.enrollmentId,
    code: codeAt(s.enrollment.manualKey, Math.floor(now / 30000)),
    recoverySaved: true,
  });
  assert.equal(response.status, 200, "synthetic enrollment must succeed");
  const parsed = accountSecurityStatus.safeParse(await response.json());
  assert.ok(parsed.success);
  assert.equal(parsed.data.state, "assured");
  return mergeCookies(s.cookie, response);
}
async function authority(db: D1Database) {
  // Only hashes can appear in assertion output, never encrypted factor/recovery
  // state, cookies, session bearer tokens or setup material.
  return {
    factor: digest(await db.prepare("SELECT * FROM account_factor ORDER BY user_id").raw()),
    epoch: digest(
      await db
        .prepare("SELECT user_id,epoch,changed_at FROM account_security ORDER BY user_id")
        .raw(),
    ),
    sessions: digest(await db.prepare("SELECT * FROM session ORDER BY id").raw()),
    protection: digest(
      await db
        .prepare(
          "SELECT session_id,user_id,security_generation,epoch,factor_at,factor_generation,recovery_until FROM account_session_protection ORDER BY session_id",
        )
        .raw(),
    ),
  };
}
async function refused(response: Response) {
  assert.equal(response.status, 409, "final ceremony must deliberately refuse stale evidence");
  const body: unknown = await response.json();
  assert.ok(body && typeof body === "object");
  assert.equal("recoveryCodes" in body, false, "refusal must not return recovery material");
  assert.equal("state" in body, false, "refusal must not return promoted status");
  const error = body as { error?: { code?: unknown } };
  assert.equal(error.error?.code, "security_conflict");
}
async function futureWindow(db: D1Database, key: string) {
  const current = Math.floor((await clock(db)) / 30000);
  const currentCodes = new Set([-1, 0, 1].map((offset) => codeAt(key, current + offset)));
  for (let offset = 4; offset <= 8; offset++) {
    const code = codeAt(key, current + offset);
    if (!currentCodes.has(code)) return { code, at: (current + offset) * 30000 + 15000 };
  }
  throw new Error("synthetic clock witness unavailable");
}

/** Intercept one final native batch after preflight/crypto and before dispatch.
 * Every statement still executes in migrated D1; no SQL or production hook is
 * replaced. The supplied state change is committed through the original DB. */
function beforeFinalBatch(
  db: D1Database,
  matches: (sql: string) => boolean,
  change: () => Promise<void>,
) {
  const sqls = new WeakMap<object, string>();
  const raw = new WeakMap<object, D1PreparedStatement>();
  let reached = false;
  function statement(target: D1PreparedStatement, sql: string): D1PreparedStatement {
    const wrapped = new Proxy(target, {
      get(value, key) {
        if (key === "bind")
          return (...parameters: unknown[]) => statement(value.bind(...parameters), sql);
        const member: unknown = Reflect.get(value, key);
        return typeof member === "function" ? member.bind(value) : member;
      },
    });
    sqls.set(wrapped, sql);
    raw.set(wrapped, target);
    return wrapped;
  }
  const wrapped = new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => statement(target.prepare(sql), sql);
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          if (!reached && statements.some((item) => matches(sqls.get(item) ?? ""))) {
            reached = true;
            await change();
          }
          return target.batch(statements.map((item) => raw.get(item) ?? item));
        };
      const member: unknown = Reflect.get(target, key);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
  return { db: wrapped, reached: () => reached };
}

test("enrollment confirmation cannot promote a TOTP step outside the executing SQLite window", async (t) => {
  const s = await setup("final-clock-confirm@example.test");
  t.after(s.f.dispose);
  const before = await authority(s.f.env.DB);
  const notices = s.f.outbox.length;
  const witness = await futureWindow(s.f.env.DB, s.enrollment.manualKey);
  t.mock.method(Date, "now", () => witness.at);
  let response: Response;
  try {
    response = await post(s.f, s.cookie, confirmAccountEnrollment.path, {
      enrollmentId: s.enrollment.enrollmentId,
      code: witness.code,
      recoverySaved: true,
    });
  } finally {
    t.mock.restoreAll();
  }
  await refused(response);
  assert.deepEqual(await authority(s.f.env.DB), before);
  assert.equal(s.f.outbox.length, notices, "denied enrollment must send no completion notice");
  // Optional setup (ADR 0171): the refusal leaves the account unenrolled, not assured.
  const status = await s.f.request("/api/account-security", {
    cookie: mergeCookies(s.cookie, response),
  });
  const parsed = accountSecurityStatus.safeParse(await status.json());
  assert.ok(parsed.success);
  assert.deepEqual([parsed.data.state, parsed.data.enrolled], ["unenrolled", false]);
});

for (const alreadyAssured of [false]) {
  test(`factor verification cannot consume an out-of-SQL-window step for ${alreadyAssured ? "assured" : "bootstrap"} sessions`, async (t) => {
    const s = await setup(`final-clock-verify-${alreadyAssured}@example.test`);
    t.after(s.f.dispose);
    const assured = await enroll(s);
    let cookie = assured;
    if (!alreadyAssured) {
      const signedIn = await post(s.f, "", "/api/auth/sign-in/email", { email: s.email, password });
      assert.equal(signedIn.status, 200);
      cookie = mergeCookies("", signedIn);
    }
    const before = await authority(s.f.env.DB);
    const notices = s.f.outbox.length;
    const witness = await futureWindow(s.f.env.DB, s.enrollment.manualKey);
    t.mock.method(Date, "now", () => witness.at);
    let response: Response;
    try {
      response = await post(s.f, cookie, verifyAccountFactor.path, { code: witness.code });
    } finally {
      t.mock.restoreAll();
    }
    await refused(response);
    assert.deepEqual(await authority(s.f.env.DB), before);
    assert.equal(s.f.outbox.length, notices);
    const status = await s.f.request("/api/account-security", {
      cookie: mergeCookies(cookie, response),
    });
    const parsed = accountSecurityStatus.safeParse(await status.json());
    assert.ok(parsed.success);
    assert.equal(parsed.data.state, alreadyAssured ? "assured" : "challenge-required");
  });
}

test("recovery cannot consume its code or advance the epoch after primary freshness changes before dispatch", async (t) => {
  const s = await setup("final-clock-recovery@example.test");
  t.after(s.f.dispose);
  const cookie = await enroll(s);
  const original = s.f.env.DB;
  const before = await authority(original);
  const notices = s.f.outbox.length;
  const held = beforeFinalBatch(
    original,
    (sql) => sql.startsWith("UPDATE account_factor SET recovery_codes="),
    async () => {
      await original
        .prepare(`UPDATE account_session_protection SET primary_at=${SECURITY_NOW_SQL}-600001`)
        .run();
    },
  );
  s.f.env.DB = held.db;
  let response: Response;
  try {
    response = await post(s.f, cookie, recoverAccountFactor.path, {
      code: s.enrollment.recoveryCodes[0]!,
    });
  } finally {
    s.f.env.DB = original;
  }
  assert.equal(held.reached(), true, "final recovery native batch must be reached");
  await refused(response);
  assert.deepEqual(await authority(original), before);
  assert.equal(s.f.outbox.length, notices, "refused recovery sends no committed notice");
});

for (const stale of ["factor"] as const) {
  test(`recovery-code regeneration rechecks ${stale} freshness in its final native batch`, async (t) => {
    const s = await setup(`final-clock-regeneration-${stale}@example.test`);
    t.after(s.f.dispose);
    const cookie = await enroll(s);
    const approved = await post(s.f, cookie, authorizeAccountAction.path, {
      method: "POST",
      path: regenerateAccountRecoveryCodes.path,
      bodySha256: createHash("sha256").update("{}").digest("hex"),
    });
    assert.equal(approved.status, 200);
    const parsed = authorizeAccountAction.response.safeParse(await approved.json());
    assert.ok(parsed.success);
    const original = s.f.env.DB;
    const notices = s.f.outbox.length;
    let expected = await authority(original);
    const held = beforeFinalBatch(
      original,
      (sql) => sql.startsWith("UPDATE account_factor SET recovery_codes="),
      async () => {
        await original
          .prepare(`UPDATE account_session_protection SET factor_at=${SECURITY_NOW_SQL}-300001`)
          .run();
        expected = await authority(original);
      },
    );
    s.f.env.DB = held.db;
    let response: Response;
    try {
      response = await post(
        s.f,
        cookie,
        regenerateAccountRecoveryCodes.path,
        {},
        { "X-Senlo-Action-Proof": parsed.data.proofId },
      );
    } finally {
      s.f.env.DB = original;
    }
    assert.equal(held.reached(), true, "final regeneration native batch must be reached");
    await refused(response);
    assert.deepEqual(await authority(original), expected);
    assert.equal(s.f.outbox.length, notices, "refused regeneration sends no committed notice");
    const proof = await original
      .prepare("SELECT consumed_by FROM account_action_proof WHERE id=?")
      .bind(parsed.data.proofId)
      .first<{ consumed_by: string | null }>();
    assert.ok(proof);
    assert.equal(proof.consumed_by, null, "failed final batch must not reserve its action proof");
  });
}
