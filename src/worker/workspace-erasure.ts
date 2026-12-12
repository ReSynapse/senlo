import type { Context } from "hono";
import type { AppBindings, AppEnv } from "./env.ts";
import { erasureEntry, flushAfterCommit, journalStatement } from "./erasure-journal.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { RETIRE_CONFLICT } from "./object-purge.ts";
import {
  memberRemovalStatements,
  workspaceErasureStatements,
  type ReplayStatement,
} from "./restore-replay.ts";

const bind = (db: D1Database, steps: ReplayStatement[]) =>
  steps.map((step) => db.prepare(step.sql).bind(...step.params));

/**
 * Workspace deletion in one batch (ADR 0157, ADR 0217): the journal row,
 * retirement of every stored file the workspace references, and the delete
 * that cascades its rows commit together. Better Auth calls this from its
 * before-delete hook, after its own membership and permission checks; its own
 * deletes then find nothing.
 */
export async function deleteWorkspace(c: Context<AppEnv>, organizationId: string) {
  const db = c.env.DB,
    now = Date.now(),
    journal = erasureEntry("workspace_deleted", { organizationId }, now);
  await db.batch([
    journalStatement(db, journal, "EXISTS (SELECT 1 FROM organization WHERE id=?)", [
      organizationId,
    ]),
    ...bind(db, workspaceErasureStatements([organizationId], now)),
  ]);
  await flushAfterCommit(c.env, [journal]);
}

/**
 * A member is removed with their own Drive files in that workspace, journalled
 * in the same batch (ADR 0217). Better Auth calls this from its before-remove
 * hook, after its own checks; its own delete then finds nothing.
 */
export async function removeWorkspaceMember(
  c: Context<AppEnv>,
  organizationId: string,
  userId: string,
) {
  const db = c.env.DB,
    now = Date.now(),
    journal = erasureEntry("member_removed", { organizationId, userId }, now);
  await db.batch([
    journalStatement(
      db,
      journal,
      "EXISTS (SELECT 1 FROM member WHERE organization_id=? AND user_id=?)",
      [organizationId, userId],
    ),
    ...bind(db, memberRemovalStatements(organizationId, userId, now)),
  ]);
  await flushAfterCommit(c.env, [journal]);
}

/** Binds org, user: true while the person is not a member. A concurrent rejoin
 * keeps its files. */
const FORMER = "NOT EXISTS (SELECT 1 FROM member WHERE organization_id=?1 AND user_id=?2)";

/** The same erasure for someone whose membership is already gone. Returns the
 * journal entry for flushing. */
function settleFormerMember(db: D1Database, org: string, user: string, now: number) {
  const journal = erasureEntry("member_removed", { organizationId: org, userId: user }, now);
  return {
    journal,
    batch: db.batch([
      journalStatement(
        db,
        journal,
        "NOT EXISTS (SELECT 1 FROM member WHERE organization_id=? AND user_id=?) AND EXISTS (SELECT 1 FROM organization WHERE id=?)",
        [org, user, org],
      ),
      db
        .prepare(
          `INSERT INTO object_purge(object_key,retired_at) SELECT object_key,?3 FROM drive_version
          WHERE organization_id=?1 AND item_id IN (SELECT id FROM drive_item WHERE organization_id=?1 AND owner_user_id=?2)
          AND ${FORMER} ${RETIRE_CONFLICT}`,
        )
        .bind(org, user, now),
      db
        .prepare(
          `DELETE FROM drive_item WHERE organization_id=?1 AND owner_user_id=?2 AND ${FORMER}`,
        )
        .bind(org, user),
      // Their automatic reply and the signature on their own address (ADR 0232).
      db
        .prepare(
          `UPDATE mailbox SET auto_reply_enabled=0,auto_reply_by=NULL,auto_reply_revision=auto_reply_revision+1
          WHERE organization_id=?1 AND auto_reply_by=?2 AND ${FORMER}`,
        )
        .bind(org, user),
      db
        .prepare(
          `UPDATE mailbox SET signature='' WHERE organization_id=?1 AND user_id=?2 AND ${FORMER}`,
        )
        .bind(org, user),
    ]),
  };
}

/** After Better Auth commits a member leaving (it has no hook for that). */
export async function settleLeftMember(c: Context<AppEnv>, organizationId: string, userId: string) {
  const { journal, batch } = settleFormerMember(c.env.DB, organizationId, userId, Date.now());
  await batch;
  await flushAfterCommit(c.env, [journal]);
}

/**
 * Nightly backstop: personal Drive files whose owner is no longer a member of
 * that workspace (a leave whose follow-up batch failed, or files from before
 * ADR 0217) are removed with a journal row.
 */
export async function sweepFormerMemberDrive(env: AppBindings, now = Date.now()) {
  assertLiveService(env);
  const pairs = (
    await env.DB.prepare(
      `SELECT DISTINCT i.organization_id AS org, i.owner_user_id AS user FROM drive_item i
      WHERE i.owner_user_id IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM member m WHERE m.organization_id=i.organization_id AND m.user_id=i.owner_user_id)
      LIMIT 20`,
    ).all<{ org: string; user: string }>()
  ).results;
  const journals = [];
  for (const { org, user } of pairs) {
    const settled = settleFormerMember(env.DB, org, user, now);
    await settled.batch;
    journals.push(settled.journal);
  }
  await flushAfterCommit(env, journals);
  return pairs.length;
}
