import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestD1 } from "../support/d1.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { SECURITY_NOW_SQL } from "../../src/worker/account-security-clock.ts";
import {
  SESSION_RETENTION_SWEEP_LIMIT,
  sweepExpiredSessions,
} from "../../src/worker/session-retention.ts";
import { DAY_MS, SERVICE_POLICY } from "../../src/core/contracts/service-policy.ts";

const environment = (DB: D1Database, SERVICE_MODE = "live") =>
  ({ DB, SERVICE_MODE }) as AppBindings;

async function sqlNow(db: D1Database) {
  const row = await db.prepare(`SELECT ${SECURITY_NOW_SQL} AS now`).first<{ now: number }>();
  assert.ok(row);
  return row.now;
}

function session(db: D1Database, id: string, expiresAt: number) {
  return db
    .prepare(
      "INSERT INTO session(id,user_id,token,expires_at,updated_at,ip_address,user_agent) VALUES(?,'retention-user',?,?,1,'198.51.100.7','Synthetic agent')",
    )
    .bind(id, `token-${id}`, expiresAt);
}

function verification(db: D1Database, id: string, expiresAt: number) {
  return db
    .prepare(
      "INSERT INTO verification(id,identifier,value,expires_at) VALUES(?,'synthetic-identifier','1',?)",
    )
    .bind(id, expiresAt);
}

test("deletes sessions only after the retention period and verifications a day after expiry", async (t) => {
  const fixture = await createTestD1();
  t.after(fixture.dispose);
  const db = fixture.db;
  const now = await sqlNow(db);
  const retention = SERVICE_POLICY.expiredSessionRetentionDays * DAY_MS;
  await db.batch([
    db.prepare(
      "INSERT INTO user(id,name,email) VALUES('retention-user','Synthetic retention','retention@example.test')",
    ),
    session(db, "live", now + DAY_MS),
    session(db, "recently-expired", now - DAY_MS),
    session(db, "inside-retention", now - retention + 60_000),
    session(db, "past-retention", now - retention - 60_000),
    db.prepare(
      "INSERT INTO account_session_protection(session_id,user_id,security_generation,epoch) VALUES('past-retention','retention-user','synthetic-generation',1)",
    ),
    verification(db, "verification-live", now + 60_000),
    verification(db, "verification-fresh", now - 60_000),
    verification(db, "verification-old", now - DAY_MS - 60_000),
  ]);

  const result = await sweepExpiredSessions(environment(db));
  assert.deepEqual(result, { deletedSessions: 1, deletedVerifications: 1, deletedInvitations: 0 });

  const sessions = await db.prepare("SELECT id FROM session ORDER BY id").raw();
  assert.deepEqual(sessions.flat(), ["inside-retention", "live", "recently-expired"]);
  const protection = await db
    .prepare("SELECT count(*) AS n FROM account_session_protection")
    .first<{ n: number }>();
  assert.equal(protection?.n, 0, "the protection row cascades with its session");
  const verifications = await db.prepare("SELECT id FROM verification ORDER BY id").raw();
  assert.deepEqual(verifications.flat(), ["verification-fresh", "verification-live"]);
  assert.ok(await db.prepare("SELECT 1 FROM user WHERE id='retention-user'").first());

  assert.deepEqual(await sweepExpiredSessions(environment(db)), {
    deletedSessions: 0,
    deletedVerifications: 0,
    deletedInvitations: 0,
  });
});

test("deletes closed invitations and their invitee emails after the retention period", async (t) => {
  const fixture = await createTestD1();
  t.after(fixture.dispose);
  const db = fixture.db;
  const now = await sqlNow(db);
  const retention = SERVICE_POLICY.closedInvitationRetentionDays * DAY_MS;
  const invitation = (id: string, status: string, createdAt: number, expiresAt: number) =>
    db
      .prepare(
        "INSERT INTO invitation(id,organization_id,email,role,status,expires_at,created_at,inviter_id) VALUES(?,'org',?,'member',?,?,?,'retention-user')",
      )
      .bind(id, `${id}@invitee.test`, status, expiresAt, createdAt);
  await db.batch([
    db.prepare(
      "INSERT INTO user(id,name,email) VALUES('retention-user','Synthetic retention','retention@example.test')",
    ),
    db.prepare(
      "INSERT INTO organization(id,name,slug,created_at) VALUES('org','Synthetic workspace','invitation-retention',1)",
    ),
    invitation("pending-live", "pending", now - DAY_MS, now + 6 * DAY_MS),
    invitation("pending-recently-expired", "pending", now - 8 * DAY_MS, now - DAY_MS),
    invitation(
      "pending-long-expired",
      "pending",
      now - retention - 8 * DAY_MS,
      now - retention - DAY_MS,
    ),
    invitation("canceled-recent", "canceled", now - DAY_MS, now + 6 * DAY_MS),
    invitation("canceled-old", "canceled", now - retention - 60_000, now - retention + 7 * DAY_MS),
    invitation("rejected-old", "rejected", now - retention - 60_000, now - retention + 7 * DAY_MS),
    invitation("accepted-old", "accepted", now - retention - 60_000, now - retention + 7 * DAY_MS),
  ]);
  const result = await sweepExpiredSessions(environment(db));
  assert.equal(result.deletedInvitations, 4);
  const left = await db
    .prepare("SELECT id,email FROM invitation ORDER BY id")
    .all<{ id: string; email: string }>();
  assert.deepEqual(
    left.results.map((row) => row.id),
    ["canceled-recent", "pending-live", "pending-recently-expired"],
  );
  assert.ok(left.results.every((row) => !row.email.startsWith("pending-long")));
});

test("drains old sessions in bounded pages", async (t) => {
  const fixture = await createTestD1();
  t.after(fixture.dispose);
  const db = fixture.db;
  const old = (await sqlNow(db)) - SERVICE_POLICY.expiredSessionRetentionDays * DAY_MS - DAY_MS;
  await db.batch([
    db.prepare(
      "INSERT INTO user(id,name,email) VALUES('retention-user','Synthetic retention','retention@example.test')",
    ),
    db
      .prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<?)
        INSERT INTO session(id,user_id,token,expires_at,updated_at)
        SELECT printf('old-%05d',i),'retention-user',printf('token-%05d',i),?+i,1 FROM n`)
      .bind(SESSION_RETENTION_SWEEP_LIMIT + 4, old),
  ]);
  const first = await sweepExpiredSessions(environment(db));
  assert.equal(first.deletedSessions, SESSION_RETENTION_SWEEP_LIMIT);
  const second = await sweepExpiredSessions(environment(db));
  assert.equal(second.deletedSessions, 5);
});
