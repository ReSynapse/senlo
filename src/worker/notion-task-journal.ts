import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createDb, type Database } from "./db/client.ts";
import { notionTask, notionTaskAttempt } from "./db/schema/notion.ts";
import { assertNotionTaskActor, type NotionActor } from "./notion-connection.ts";
import { assertLiveService } from "./recovery-mode.ts";
import {
  notionId,
  notionTaskReason,
  notionTaskReceiptSchema,
} from "../core/contracts/notion-types.ts";
import { ownedMail } from "./mail-service.ts";
import type { AppBindings } from "./env.ts";

export type TaskAttempt = typeof notionTaskAttempt.$inferSelect;
export type TaskBinding = typeof notionTask.$inferSelect;
export const taskMissing = () =>
  new HTTPException(404, { message: "Notion task attempt is unavailable." });
export const taskConflict = () =>
  new HTTPException(409, {
    message: "Notion task changed or needs review. Refresh its receipt before continuing.",
  });

export async function findTaskAttempt(db: Database, org: string, id: string) {
  const [row] = await db
    .select()
    .from(notionTaskAttempt)
    .where(and(eq(notionTaskAttempt.id, id), eq(notionTaskAttempt.organizationId, org)))
    .limit(1);
  return row ?? null;
}
export async function findTaskBinding(db: Database, org: string, id: string) {
  const [row] = await db
    .select()
    .from(notionTask)
    .where(and(eq(notionTask.id, id), eq(notionTask.organizationId, org)))
    .limit(1);
  return row ?? null;
}

export async function expireTaskAttempt(env: AppBindings, row: TaskAttempt, now = Date.now()) {
  assertLiveService(env);
  if ((row.state !== "preparing" && row.state !== "writing") || row.leaseUntil > now) return;
  await createDb(env.DB)
    .update(notionTaskAttempt)
    .set({
      state: row.state === "preparing" ? "cancelled" : "unknown",
      reason: "timeout",
      revision: sql`${notionTaskAttempt.revision} + 1`,
      leaseUntil: 0,
      updatedAt: now,
    })
    .where(
      and(
        eq(notionTaskAttempt.id, row.id),
        eq(notionTaskAttempt.organizationId, row.organizationId),
        eq(notionTaskAttempt.state, row.state),
        eq(notionTaskAttempt.revision, row.revision),
        sql`${notionTaskAttempt.leaseUntil} <= ${now}`,
      ),
    );
}

export async function taskReceipt(
  env: AppBindings,
  actor: NotionActor,
  id: string,
  existing = false,
) {
  assertLiveService(env);
  await assertNotionTaskActor(env, actor);
  const db = createDb(env.DB);
  let row = await findTaskAttempt(db, actor.organizationId, id);
  if (!row) throw taskMissing();
  await expireTaskAttempt(env, row);
  row = await findTaskAttempt(db, actor.organizationId, id);
  if (!row) throw taskMissing();
  const task = await findTaskBinding(db, actor.organizationId, row.taskId);
  if (!task) throw taskMissing();
  if (
    row.payload.snapshot.sourceMailId !== task.sourceMailId ||
    row.payload.snapshot.dataSourceId !== task.dataSourceId ||
    row.payload.snapshot.workspaceId !== task.workspaceId
  )
    throw taskConflict();
  await assertNotionTaskActor(env, actor);
  const active = task.activeAttemptId === row.id && task.state === "open" && task.pageId === null;
  const reason = notionTaskReason.safeParse(row.reason);
  return notionTaskReceiptSchema.parse({
    taskId: task.id,
    taskState: task.state,
    existing: existing || task.activeAttemptId !== row.id,
    attempt: {
      id: row.id,
      taskId: task.id,
      mailId: task.mailId,
      state: row.state,
      revision: row.revision,
      createdAt: row.createdAt,
      startedAt: row.startedAt,
      updatedAt: row.updatedAt,
      leaseUntil: row.leaseUntil,
      reason: row.reason === null ? null : reason.success ? reason.data : "receipt_missing",
      snapshot: row.payload.snapshot,
      pageId: row.pageId,
      pageUrl: row.pageId ? `https://www.notion.so/${row.pageId.replaceAll("-", "")}` : null,
      canReconcile: active && row.state === "unknown" && row.leaseUntil <= Date.now(),
      canRetry:
        active &&
        task.mailId !== null &&
        row.pageId === null &&
        row.evidencePageIds.length === 0 &&
        (row.state === "cancelled" || row.state === "not_created"),
    },
  });
}

export async function mailTaskReceipt(
  env: AppBindings,
  actor: NotionActor,
  mailId: string,
  dataSourceId?: string,
) {
  assertLiveService(env);
  await assertNotionTaskActor(env, actor);
  const db = createDb(env.DB);
  await ownedMail(db, actor.organizationId, mailId);
  const [task] = await db
    .select()
    .from(notionTask)
    .where(
      and(
        eq(notionTask.organizationId, actor.organizationId),
        eq(notionTask.sourceMailId, mailId),
        dataSourceId ? eq(notionTask.dataSourceId, notionId.parse(dataSourceId)) : undefined,
      ),
    )
    .orderBy(desc(notionTask.updatedAt), desc(notionTask.id))
    .limit(1);
  if (!task) {
    await assertNotionTaskActor(env, actor);
    return null;
  }
  if (!task.activeAttemptId) {
    if (task.state === "open" && task.pageId === null) {
      await assertNotionTaskActor(env, actor);
      return null;
    }
    throw taskConflict();
  }
  const attempt = await findTaskAttempt(db, actor.organizationId, task.activeAttemptId);
  if (!attempt || attempt.taskId !== task.id) throw taskConflict();
  return taskReceipt(env, actor, task.activeAttemptId, true);
}

function evidence(ids: readonly string[]) {
  if (ids.length > 2) throw taskConflict();
  const parsed = [...new Set(ids.map((id) => notionId.parse(id)))];
  return sql`(SELECT json_group_array(value) FROM
    (SELECT value FROM json_each(${notionTaskAttempt.evidencePageIds})
     UNION SELECT value FROM json_each(${JSON.stringify(parsed)})))`;
}

/** Before dispatch only. An expired/cancelled preparation cannot be revived. */
export async function cancelTaskPreparation(env: AppBindings, row: TaskAttempt, reason: string) {
  assertLiveService(env);
  const parsed = notionTaskReason.safeParse(reason);
  await createDb(env.DB)
    .update(notionTaskAttempt)
    .set({
      state: "cancelled",
      reason: parsed.success ? parsed.data : "connection_unavailable",
      leaseUntil: 0,
      updatedAt: Date.now(),
      revision: sql`${notionTaskAttempt.revision} + 1`,
    })
    .where(
      and(
        eq(notionTaskAttempt.id, row.id),
        eq(notionTaskAttempt.organizationId, row.organizationId),
        eq(notionTaskAttempt.attemptToken, row.attemptToken ?? ""),
        eq(notionTaskAttempt.state, "preparing"),
      ),
    );
}

/** Provider evidence belongs to the organization journal even if the actor lost
 * access after dispatch. Returning a public receipt separately checks authority.
 */
export async function markTaskUnknown(
  env: AppBindings,
  row: TaskAttempt,
  reason: string,
  observed: readonly string[] = [],
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    ids = evidence(observed),
    now = Date.now(),
    parsed = notionTaskReason.safeParse(reason);
  await db.batch([
    db
      .update(notionTaskAttempt)
      .set({
        state: sql`CASE WHEN json_array_length(${ids}) > 1 THEN 'conflict' ELSE 'unknown' END`,
        evidencePageIds: ids,
        reason: parsed.success ? parsed.data : "provider_unavailable",
        leaseUntil: 0,
        updatedAt: now,
        revision: sql`${notionTaskAttempt.revision} + 1`,
      })
      .where(
        and(
          eq(notionTaskAttempt.id, row.id),
          eq(notionTaskAttempt.organizationId, row.organizationId),
          eq(notionTaskAttempt.attemptToken, row.attemptToken ?? ""),
          inArray(notionTaskAttempt.state, ["writing", "unknown"]),
        ),
      ),
    db
      .update(notionTask)
      .set({ state: "conflict", updatedAt: now, revision: sql`${notionTask.revision} + 1` })
      .where(
        and(
          eq(notionTask.id, row.taskId),
          eq(notionTask.organizationId, row.organizationId),
          sql`EXISTS (SELECT 1 FROM notion_task_attempt a WHERE a.id = ${row.id} AND a.task_id = ${row.taskId}
          AND a.organization_id = ${row.organizationId} AND a.state = 'conflict')`,
        ),
      ),
  ]);
}

export async function refuseTaskWrite(env: AppBindings, row: TaskAttempt, reason: string) {
  assertLiveService(env);
  const parsed = notionTaskReason.safeParse(reason);
  await createDb(env.DB)
    .update(notionTaskAttempt)
    .set({
      state: "not_created",
      reason: parsed.success ? parsed.data : "provider_refused",
      leaseUntil: 0,
      updatedAt: Date.now(),
      revision: sql`${notionTaskAttempt.revision} + 1`,
    })
    .where(
      and(
        eq(notionTaskAttempt.id, row.id),
        eq(notionTaskAttempt.organizationId, row.organizationId),
        eq(notionTaskAttempt.attemptToken, row.attemptToken ?? ""),
        inArray(notionTaskAttempt.state, ["writing", "unknown"]),
        sql`${notionTaskAttempt.pageId} IS NULL AND json_array_length(${notionTaskAttempt.evidencePageIds}) = 0`,
        sql`EXISTS (SELECT 1 FROM notion_task t WHERE t.id = ${row.taskId} AND t.organization_id = ${row.organizationId}
      AND t.active_attempt_id = ${row.id} AND t.state = 'open' AND t.page_id IS NULL)`,
      ),
    );
}

export async function acceptTaskWrite(env: AppBindings, row: TaskAttempt, pageId: string) {
  assertLiveService(env);
  const page = notionId.parse(pageId),
    db = createDb(env.DB),
    now = Date.now(),
    ids = evidence([page]);
  const conflict = sql`(${notionTaskAttempt.state} IN ('not_created','cancelled','conflict')
    OR (${notionTaskAttempt.pageId} IS NOT NULL AND ${notionTaskAttempt.pageId} != ${page})
    OR json_array_length(${ids}) > 1
    OR EXISTS (SELECT 1 FROM notion_task t WHERE t.id = ${row.taskId} AND t.organization_id = ${row.organizationId}
      AND (t.state = 'conflict' OR t.active_attempt_id IS NOT ${row.id} OR (t.page_id IS NOT NULL AND t.page_id != ${page}))))`;
  await db.batch([
    db
      .update(notionTaskAttempt)
      .set({
        state: sql`CASE WHEN ${conflict} THEN 'conflict' ELSE 'created' END`,
        pageId: sql`coalesce(${notionTaskAttempt.pageId}, ${page})`,
        evidencePageIds: ids,
        reason: sql`CASE WHEN ${conflict} THEN 'ambiguous_receipt' ELSE NULL END`,
        leaseUntil: 0,
        updatedAt: now,
        revision: sql`${notionTaskAttempt.revision} + 1`,
      })
      .where(
        and(
          eq(notionTaskAttempt.id, row.id),
          eq(notionTaskAttempt.organizationId, row.organizationId),
          eq(notionTaskAttempt.attemptToken, row.attemptToken ?? ""),
          sql`NOT (${notionTaskAttempt.state} = 'created' AND ${notionTaskAttempt.pageId} = ${page}
        AND EXISTS (SELECT 1 FROM notion_task t WHERE t.id = ${row.taskId} AND t.organization_id = ${row.organizationId}
          AND t.page_id = ${page} AND t.state = 'created'))`,
        ),
      ),
    db
      .update(notionTask)
      .set({
        pageId: sql`coalesce(${notionTask.pageId}, (SELECT a.page_id FROM notion_task_attempt a WHERE a.id = ${row.id} AND a.organization_id = ${row.organizationId}))`,
        state: sql`CASE WHEN ${notionTask.state} = 'conflict' OR (${notionTask.pageId} IS NOT NULL AND ${notionTask.pageId} != ${page})
        OR EXISTS (SELECT 1 FROM notion_task_attempt a WHERE a.id = ${row.id} AND a.organization_id = ${row.organizationId} AND a.state = 'conflict')
        THEN 'conflict' ELSE 'created' END`,
        updatedAt: now,
        revision: sql`${notionTask.revision} + 1`,
      })
      .where(
        and(
          eq(notionTask.id, row.taskId),
          eq(notionTask.organizationId, row.organizationId),
          sql`EXISTS (SELECT 1 FROM notion_task_attempt a WHERE a.id = ${row.id} AND a.task_id = ${row.taskId}
        AND a.organization_id = ${row.organizationId} AND a.attempt_token = ${row.attemptToken} AND a.page_id IS NOT NULL AND a.state IN ('created','conflict'))`,
          sql`NOT (${notionTask.state} = 'created' AND ${notionTask.pageId} = ${page})`,
        ),
      ),
  ]);
}
