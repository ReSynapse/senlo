import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTestD1 } from "../support/d1.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import {
  ACCOUNT_PENDING_SWEEP_LIMIT,
  ACCOUNT_PROOF_SWEEP_LIMIT,
  sweepExpiredAccountSecurity,
} from "../../src/worker/account-security-cleanup.ts";
import { SECURITY_NOW_SQL } from "../../src/worker/account-security-clock.ts";

const environment = (DB: D1Database) => ({ DB, SERVICE_MODE: "live" }) as AppBindings;
async function sqlNow(db: D1Database) {
  const row = await db.prepare(`SELECT ${SECURITY_NOW_SQL} AS now`).first<{ now: number }>();
  assert.ok(row);
  return row.now;
}
async function counts(db: D1Database) {
  return db
    .prepare(`SELECT
    (SELECT count(*) FROM account_action_proof) AS proofs,
    (SELECT count(*) FROM account_factor WHERE pending_id IS NOT NULL) AS pending`)
    .first<{ proofs: number; pending: number }>();
}
async function seedOwner(db: D1Database) {
  await db.batch([
    db.prepare(
      "INSERT INTO user(id,name,email) VALUES('cleanup-owner','Synthetic cleanup','cleanup-owner@example.test')",
    ),
    db.prepare(
      "INSERT INTO session(id,user_id,token,expires_at,updated_at) VALUES('cleanup-session','cleanup-owner','synthetic-cleanup-session',9000000000000,1)",
    ),
    db.prepare(
      "INSERT INTO account_security(user_id,epoch,required,enrollment_start_tat,proof_mint_tat) VALUES('cleanup-owner',17,1,9123456,9234567)",
    ),
    db.prepare(
      "INSERT INTO account_session_protection(session_id,user_id,security_generation,epoch,enrollment_start_tat,proof_mint_tat) VALUES('cleanup-session','cleanup-owner','synthetic-cleanup-generation',17,9345678,9456789)",
    ),
  ]);
}
function proof(db: D1Database, id: string, expiresAt: number, consumed: string | null) {
  return db
    .prepare(`INSERT INTO account_action_proof
    (id,session_id,user_id,security_generation,epoch,factor_generation,method,path,body_sha256,expires_at,consumed_by)
    VALUES(?,'cleanup-session','cleanup-owner','synthetic-cleanup-generation',17,9,'POST','/api/synthetic',?,?,?)`)
    .bind(id, "a".repeat(64), expiresAt, consumed);
}
async function retainedAuthority(db: D1Database) {
  return {
    factors: await db
      .prepare(
        "SELECT user_id,security_generation,generation,secret,recovery_codes,last_step FROM account_factor ORDER BY user_id",
      )
      .raw(),
    account: await db.prepare("SELECT * FROM account_security ORDER BY user_id").raw(),
    sessions: await db
      .prepare("SELECT * FROM account_session_protection ORDER BY session_id")
      .raw(),
  };
}

/** Hold only this fixture's actual statement dispatch. No production clock or
 * global signal/SQL behavior is replaced, and all statements still run in D1. */
function observeDatabase(
  db: D1Database,
  beforeRun: (sql: string) => Promise<void> = async () => {},
  prepared: string[] = [],
): D1Database {
  function statement(original: D1PreparedStatement, sql: string): D1PreparedStatement {
    return new Proxy(original, {
      get(target, key) {
        if (key === "bind") return (...values: unknown[]) => statement(target.bind(...values), sql);
        if (key === "run")
          return async () => {
            await beforeRun(sql);
            return target.run();
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare")
        return (sql: string) => {
          prepared.push(sql);
          return statement(target.prepare(sql), sql);
        };
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("security cleanup drains bounded expired pages, preserves live authority and reports remaining oldest ages", async (t) => {
  const fixture = await createTestD1();
  t.after(fixture.dispose);
  const db = fixture.db;
  await seedOwner(db);
  const base = (await sqlNow(db)) - 120000;
  const live = base + 3600000;
  await db.batch([
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<69)
      INSERT INTO user(id,name,email) SELECT printf('pending-%03d',i),'Synthetic cleanup',printf('pending-%03d@example.test',i) FROM n`),
    db
      .prepare(`INSERT INTO account_factor(user_id,security_generation,generation,secret,recovery_codes,last_step,pending_id,pending_session_id,pending_secret,pending_recovery_codes,pending_expires_at)
      SELECT id,'synthetic-cleanup-generation',9,'synthetic-retained-factor','synthetic-retained-recovery',12345,'setup-'||id,'cleanup-session','synthetic-pending-factor','synthetic-pending-recovery',?+CAST(substr(id,9) AS INTEGER)
      FROM user WHERE id LIKE 'pending-%'`)
      .bind(base),
    db
      .prepare(`INSERT INTO account_factor(user_id,security_generation,generation,secret,recovery_codes,last_step,pending_id,pending_session_id,pending_secret,pending_recovery_codes,pending_expires_at)
      VALUES('cleanup-owner','synthetic-cleanup-generation',9,'synthetic-live-factor','synthetic-live-recovery',54321,'live-setup','cleanup-session','synthetic-live-pending','synthetic-live-pending-recovery',?)`)
      .bind(live),
    db
      .prepare(`WITH RECURSIVE positions(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM positions WHERE i<102),
      digits(d) AS (VALUES(0),(1),(2),(3),(4),(5),(6),(7),(8),(9)),
      n(i) AS (SELECT positions.i*10+digits.d FROM positions CROSS JOIN digits)
      INSERT INTO account_action_proof(id,session_id,user_id,security_generation,epoch,factor_generation,method,path,body_sha256,expires_at,consumed_by)
      SELECT printf('expired-%04d',i),'cleanup-session','cleanup-owner','synthetic-cleanup-generation',17,9,'POST','/api/synthetic',?,?+i,CASE WHEN i%2=0 THEN 'synthetic-consumed-scope' ELSE NULL END FROM n`)
      .bind("b".repeat(64), base),
    proof(db, "live-consumed", live, "synthetic-live-scope"),
    proof(db, "live-unconsumed", live, null),
  ]);
  const before = await retainedAuthority(db);
  const liveProofs = await db
    .prepare("SELECT * FROM account_action_proof WHERE id LIKE 'live-%' ORDER BY id")
    .raw();
  const livePending = await db
    .prepare("SELECT * FROM account_factor WHERE user_id='cleanup-owner'")
    .raw();
  const prepared: string[] = [];
  const low = await sqlNow(db);
  const first = await sweepExpiredAccountSecurity(
    environment(observeDatabase(db, undefined, prepared)),
  );
  const high = await sqlNow(db);
  assert.equal(first.deletedProofs, ACCOUNT_PROOF_SWEEP_LIMIT);
  assert.equal(first.clearedEnrollments, ACCOUNT_PENDING_SWEEP_LIMIT);
  assert.deepEqual(await counts(db), { proofs: 8, pending: 7 });
  assert.ok(first.oldestExpiredProofAgeMs! >= low - (base + 1024));
  assert.ok(first.oldestExpiredProofAgeMs! <= high - (base + 1024));
  assert.ok(first.oldestExpiredEnrollmentAgeMs! >= low - (base + 64));
  assert.ok(first.oldestExpiredEnrollmentAgeMs! <= high - (base + 64));
  assert.deepEqual(await retainedAuthority(db), before);
  assert.deepEqual(
    await db.prepare("SELECT * FROM account_action_proof WHERE id LIKE 'live-%' ORDER BY id").raw(),
    liveProofs,
  );
  assert.deepEqual(
    await db.prepare("SELECT * FROM account_factor WHERE user_id='cleanup-owner'").raw(),
    livePending,
  );
  const cleared = await db
    .prepare(
      "SELECT pending_id,pending_session_id,pending_secret,pending_recovery_codes,pending_expires_at FROM account_factor WHERE user_id='pending-000'",
    )
    .raw();
  assert.deepEqual(cleared, [[null, null, null, null, null]]);
  const second = await sweepExpiredAccountSecurity(environment(db));
  assert.deepEqual(second, {
    deletedProofs: 6,
    clearedEnrollments: 6,
    oldestExpiredProofAgeMs: null,
    oldestExpiredEnrollmentAgeMs: null,
  });
  assert.deepEqual(await counts(db), { proofs: 2, pending: 1 });
  assert.deepEqual(await sweepExpiredAccountSecurity(environment(db)), {
    deletedProofs: 0,
    clearedEnrollments: 0,
    oldestExpiredProofAgeMs: null,
    oldestExpiredEnrollmentAgeMs: null,
  });
  assert.deepEqual(await retainedAuthority(db), before);

  // Explain the actual global mutation statements observed above, then the
  // owned expiry-selection shape used by proof admission's bounded pruning.
  const proofPlan = await db
    .prepare("EXPLAIN QUERY PLAN " + prepared[0]!)
    .bind(ACCOUNT_PROOF_SWEEP_LIMIT)
    .all<{ detail: string }>();
  const pendingPlan = await db
    .prepare("EXPLAIN QUERY PLAN " + prepared[1]!)
    .bind(ACCOUNT_PENDING_SWEEP_LIMIT)
    .all<{ detail: string }>();
  const ownedPlan = await db
    .prepare(
      `EXPLAIN QUERY PLAN SELECT id FROM account_action_proof WHERE user_id=? AND expires_at<=${SECURITY_NOW_SQL} ORDER BY expires_at,id LIMIT 64`,
    )
    .bind("cleanup-owner")
    .all<{ detail: string }>();
  assert.ok(
    proofPlan.results.some((row) => row.detail.includes("account_action_proof_expiry_idx")),
  );
  assert.ok(
    pendingPlan.results.some((row) => row.detail.includes("account_factor_pending_expiry_idx")),
  );
  assert.ok(
    ownedPlan.results.some((row) => row.detail.includes("account_action_proof_user_expiry_idx")),
  );
  for (const plan of [proofPlan, pendingPlan, ownedPlan])
    assert.equal(
      plan.results.some((row) => row.detail.includes("USE TEMP B-TREE FOR ORDER BY")),
      false,
    );
});

test("cleanup re-evaluates a replaced live pending setup at executing D1 dispatch", async (t) => {
  const fixture = await createTestD1();
  t.after(fixture.dispose);
  const db = fixture.db;
  await seedOwner(db);
  await db
    .prepare(
      "INSERT INTO account_factor(user_id,security_generation,generation,secret,recovery_codes,last_step,pending_id,pending_secret,pending_recovery_codes,pending_expires_at) VALUES('cleanup-owner','synthetic-cleanup-generation',9,'retained-factor','retained-recovery',123,'old-setup','old-pending','old-pending-recovery',1)",
    )
    .run();
  const authority = await retainedAuthority(db);
  let replaced = false;
  const held = observeDatabase(db, async (sql) => {
    if (!sql.startsWith("UPDATE account_factor")) return;
    replaced = true;
    await db
      .prepare(
        `UPDATE account_factor SET pending_id='new-setup',pending_secret='new-pending',pending_recovery_codes='new-pending-recovery',pending_expires_at=${SECURITY_NOW_SQL}+3600000 WHERE user_id='cleanup-owner'`,
      )
      .run();
  });
  const result = await sweepExpiredAccountSecurity(environment(held));
  assert.equal(replaced, true);
  assert.equal(result.clearedEnrollments, 0);
  assert.equal(result.oldestExpiredEnrollmentAgeMs, null);
  assert.deepEqual(await retainedAuthority(db), authority);
  const row = await db
    .prepare(
      "SELECT pending_id,pending_secret,pending_recovery_codes FROM account_factor WHERE user_id='cleanup-owner'",
    )
    .first();
  assert.deepEqual(row, {
    pending_id: "new-setup",
    pending_secret: "new-pending",
    pending_recovery_codes: "new-pending-recovery",
  });
});

test("cleanup expiry follows SQLite execution time across delayed dispatch, independently of JavaScript time", async (t) => {
  const fixture = await createTestD1();
  t.after(fixture.dispose);
  const db = fixture.db;
  await seedOwner(db);
  const actual = await sqlNow(db);
  await proof(db, "future-consumed", actual + 3600000, "synthetic-live-scope").run();
  await db
    .prepare(
      "INSERT INTO account_factor(user_id,security_generation,generation,secret,recovery_codes,last_step,pending_id,pending_secret,pending_recovery_codes,pending_expires_at) VALUES('cleanup-owner','synthetic-cleanup-generation',9,'retained-factor','retained-recovery',123,'held-setup','held-pending','held-pending-recovery',?)",
    )
    .bind(actual + 3600000)
    .run();
  t.mock.method(Date, "now", () => actual + 7200000);
  const early = await sweepExpiredAccountSecurity(environment(db));
  assert.equal(early.deletedProofs, 0);
  assert.equal(early.clearedEnrollments, 0);
  t.mock.restoreAll();
  const expires = (await sqlNow(db)) + 100;
  await proof(db, "held-expiry", expires, null).run();
  await db
    .prepare("UPDATE account_factor SET pending_expires_at=? WHERE user_id='cleanup-owner'")
    .bind(expires)
    .run();
  t.mock.method(Date, "now", () => 0);
  let held = false;
  const deferred = observeDatabase(db, async (sql) => {
    if (!sql.startsWith("DELETE FROM account_action_proof")) return;
    held = true;
    for (let attempt = 0; (await sqlNow(db)) < expires; attempt++) {
      assert.ok(attempt < 100, "SQLite clock must reach the short synthetic expiry");
      await delay(10);
    }
  });
  const delayed = await sweepExpiredAccountSecurity(environment(deferred));
  t.mock.restoreAll();
  assert.equal(delayed.deletedProofs, 1);
  assert.equal(delayed.clearedEnrollments, 1);
  assert.equal(held, true);
  assert.deepEqual(
    (await db.prepare("SELECT id FROM account_action_proof ORDER BY id").all()).results,
    [{ id: "future-consumed" }],
  );
});
