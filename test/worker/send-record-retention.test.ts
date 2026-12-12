import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestD1 } from "../support/d1.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import {
  SEND_RECORD_SWEEP_LIMIT,
  sweepDeletedMailSendRecords,
} from "../../src/worker/mail-send-attempts.ts";
import { DAY_MS, SERVICE_POLICY } from "../../src/core/contracts/service-policy.ts";

const environment = (DB: D1Database, SERVICE_MODE = "live") =>
  ({ DB, SERVICE_MODE }) as AppBindings;
const snapshot = JSON.stringify({
  from: "sender@example.test",
  to: "",
  cc: "",
  bcc: "",
  subject: "",
  revision: 1,
  payloadHash: "0".repeat(64),
  attachmentRevision: 0,
});

async function seed(db: D1Database) {
  await db.batch([
    db.prepare(
      "INSERT INTO organization(id,name,slug,created_at) VALUES('org','Synthetic workspace','send-retention',1)",
    ),
    db.prepare(
      "INSERT INTO mailbox(id,organization_id,address,name) VALUES('box','org','sender@example.test','Sender')",
    ),
    db.prepare(
      "INSERT INTO mail(id,organization_id,mailbox_id,sender,recipient,subject,body,received_at) VALUES('kept-mail','org','box','sender@example.test','to@example.test','Subject','Body','2026-01-01T00:00:00.000Z')",
    ),
  ]);
}
const attempt = (db: D1Database, id: string, mailId: string | null, state: string, at: number) =>
  db
    .prepare(
      "INSERT INTO mail_send_attempt(id,organization_id,mail_id,mailbox_id,origin,state,created_at,updated_at,snapshot) VALUES(?,'org',?,'box','live',?,?,?,?)",
    )
    .bind(id, mailId, state, at, at, snapshot);

test("deletes settled send records of deleted mail after the retention period only", async (t) => {
  const fixture = await createTestD1();
  t.after(fixture.dispose);
  const db = fixture.db;
  await seed(db);
  const now = Date.now(),
    old = now - SERVICE_POLICY.deletedMailSendRecordRetentionDays * DAY_MS - 60_000,
    recent = now - DAY_MS;
  assert.ok(SERVICE_POLICY.deletedMailSendRecordRetentionDays > 1, "outlives the 24-hour quota");
  await db.batch([
    attempt(db, "deleted-accepted-old", null, "accepted", old),
    attempt(db, "deleted-refused-old", null, "not_accepted", old),
    attempt(db, "deleted-accepted-recent", null, "accepted", recent),
    attempt(db, "deleted-unknown-old", null, "unknown", old),
    attempt(db, "deleted-conflict-old", null, "conflict", old),
    attempt(db, "live-accepted-old", "kept-mail", "accepted", old),
  ]);
  assert.equal(await sweepDeletedMailSendRecords(environment(db), now), 2);
  const left = await db.prepare("SELECT id FROM mail_send_attempt ORDER BY id").raw();
  assert.deepEqual(left.flat(), [
    "deleted-accepted-recent",
    "deleted-conflict-old",
    "deleted-unknown-old",
    "live-accepted-old",
  ]);
  assert.equal(await sweepDeletedMailSendRecords(environment(db), now), 0);
});

test("drains old send records in bounded pages", async (t) => {
  const fixture = await createTestD1();
  t.after(fixture.dispose);
  const db = fixture.db;
  await seed(db);
  const now = Date.now(),
    old = now - SERVICE_POLICY.deletedMailSendRecordRetentionDays * DAY_MS - DAY_MS;
  await db
    .prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO mail_send_attempt(id,organization_id,mail_id,origin,state,created_at,updated_at,snapshot)
      SELECT printf('old-%05d',i),'org',NULL,'live','accepted',?+i,?+i,? FROM n`)
    .bind(SEND_RECORD_SWEEP_LIMIT + 4, old, old, snapshot)
    .run();
  assert.equal(await sweepDeletedMailSendRecords(environment(db), now), SEND_RECORD_SWEEP_LIMIT);
  assert.equal(await sweepDeletedMailSendRecords(environment(db), now), 5);
});
