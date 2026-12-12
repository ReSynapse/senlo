import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import { createNotionTaskInput, retryNotionTaskInput } from "../core/contracts/notion.ts";
import { notionId, notionTaskSnapshotSchema } from "../core/contracts/notion-types.ts";
import { appPath } from "../core/agent-results.ts";
import { createDb } from "./db/client.ts";
import { notionTask, notionTaskAttempt } from "./db/schema/notion.ts";
import {
  assertNotionTaskActor,
  findNotionConnection,
  notionAuthority,
  notionConnectorAuthority,
  type NotionActor,
  type NotionConnectionPorts,
} from "./notion-connection.ts";
import { findNotionMapping } from "./notion-mapping.ts";
import { notionAccess, requireNotionReconnect, type NotionAccess } from "./notion-access.ts";
import { preflightNotionTask } from "./notion-task-preflight.ts";
import { NotionProviderError } from "./notion-provider.ts";
import { ownedMail } from "./mail-service.ts";
import { assertLiveService } from "./recovery-mode.ts";
import {
  acceptTaskWrite,
  cancelTaskPreparation,
  expireTaskAttempt,
  findTaskAttempt,
  findTaskBinding,
  markTaskUnknown,
  refuseTaskWrite,
  taskConflict,
  taskMissing,
  taskReceipt,
  type TaskAttempt,
  type TaskBinding,
} from "./notion-task-journal.ts";
import type { AppBindings } from "./env.ts";
import type { NotionStoredTaskPayload } from "./notion-types.ts";
import { notionAppOrigin } from "./notion-urls.ts";

const PREPARE_LEASE = 30_000,
  WRITE_LEASE = 30_000;
type Input = z.output<typeof createNotionTaskInput>;
type Retry = { row: TaskAttempt; task: TaskBinding; revision: number };
const unavailable = () =>
  new HTTPException(503, {
    message: "Notion task service is unavailable. Refresh its receipt before continuing.",
  });

async function inputHash(mailId: string, input: Input, retry?: Retry) {
  const data = JSON.stringify({
    mailId,
    retry: retry ? [retry.row.id, retry.revision] : null,
    title: input.title,
    notes: input.notes,
    projectId: input.projectId,
    assigneeIds: [...input.assigneeIds].sort(),
    dueDate: input.dueDate,
    mappingId: input.mappingId,
    mappingRevision: input.mappingRevision,
  });
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function liveContext(
  actor: NotionActor,
  mailId: string,
  mappingId: string,
  payload: NotionStoredTaskPayload,
  access: Omit<NotionAccess, "accessToken">,
  now: number,
) {
  return sql`(${notionAuthority(actor, now, false)}
    AND EXISTS (SELECT 1 FROM mail m WHERE m.id = ${mailId} AND m.organization_id = ${actor.organizationId})
    AND EXISTS (SELECT 1 FROM notion_mapping nm JOIN notion_connection nc ON nc.id = nm.connection_id
      AND nc.organization_id = nm.organization_id
      WHERE nm.id = ${mappingId} AND nm.organization_id = ${actor.organizationId} AND nm.enabled = 1
      AND nm.revision = ${payload.snapshot.mappingRevision} AND nm.schema_hash = ${payload.schemaHash}
      AND nm.data_source_id = ${payload.snapshot.dataSourceId} AND nm.workspace_id = ${payload.snapshot.workspaceId}
      AND nc.id = ${access.connectionId} AND nc.workspace_id = ${access.workspaceId}
      AND nc.state = 'active' AND nc.refresh_state = 'idle' AND nc.token_generation = ${access.generation}
      AND nc.revision = ${access.revision}
      AND ${notionConnectorAuthority(actor.organizationId, sql.raw("nc.connected_by"))}))`;
}
const retryable = (retry: Retry) => sql`EXISTS (SELECT 1 FROM notion_task_attempt old
  WHERE old.id = ${retry.row.id} AND old.task_id = ${retry.task.id} AND old.organization_id = ${retry.row.organizationId}
  AND old.revision = ${retry.revision} AND old.state IN ('cancelled','not_created')
  AND old.page_id IS NULL AND json_array_length(old.evidence_page_ids) = 0)`;

async function reserve(
  env: AppBindings,
  actor: NotionActor,
  mailId: string,
  input: Input,
  retry?: Retry,
  requestOrigin?: string,
) {
  assertLiveService(env);
  await assertNotionTaskActor(env, actor);
  const db = createDb(env.DB),
    hash = await inputHash(mailId, input, retry),
    previous = await findTaskAttempt(db, actor.organizationId, input.id);
  if (previous) {
    const task = await findTaskBinding(db, actor.organizationId, previous.taskId);
    if (
      !task ||
      task.sourceMailId !== mailId ||
      previous.inputHash !== hash ||
      (retry && task.id !== retry.task.id)
    )
      throw taskConflict();
    return { receipt: await taskReceipt(env, actor, previous.id, true) };
  }
  const [foreign] = await db
    .select({ id: notionTaskAttempt.id })
    .from(notionTaskAttempt)
    .where(eq(notionTaskAttempt.id, input.id))
    .limit(1);
  if (foreign) throw taskMissing();
  await ownedMail(db, actor.organizationId, mailId);
  const mapping = await findNotionMapping(env, actor.organizationId);
  if (!mapping || mapping.id !== input.mappingId) throw taskMissing();
  if (!mapping.enabled || mapping.revision !== input.mappingRevision) throw taskConflict();
  const connection = await findNotionConnection(db, actor.organizationId);
  if (
    !connection ||
    connection.id !== mapping.connectionId ||
    connection.workspaceId !== mapping.workspaceId ||
    connection.state !== "active" ||
    connection.refreshState !== "idle"
  )
    throw unavailable();
  let task: TaskBinding;
  if (retry) {
    await expireTaskAttempt(env, retry.row);
    const old = await findTaskAttempt(db, actor.organizationId, retry.row.id),
      current = await findTaskBinding(db, actor.organizationId, retry.task.id);
    if (
      !old ||
      !current ||
      old.revision !== retry.revision ||
      current.activeAttemptId !== old.id ||
      current.state !== "open" ||
      current.pageId ||
      current.mailId !== mailId ||
      !["cancelled", "not_created"].includes(old.state) ||
      old.pageId ||
      old.evidencePageIds.length ||
      current.dataSourceId !== mapping.dataSourceId ||
      current.workspaceId !== mapping.workspaceId
    )
      throw taskConflict();
    task = current;
  } else {
    const taskId = crypto.randomUUID(),
      now = Date.now();
    // An empty source binding has never dispatched a task. The final attempt
    // pointer below decides which concurrent immutable preparation may proceed.
    await db.run(sql`INSERT INTO notion_task
      (id, organization_id, mail_id, source_mail_id, source_identity, workspace_id, data_source_id,
       connection_id, reference, state, revision, active_attempt_id, created_at, updated_at)
      SELECT ${taskId}, ${actor.organizationId}, ${mailId}, ${mailId}, ${`mail:${mailId}`}, ${mapping.workspaceId},
        ${mapping.dataSourceId}, ${mapping.connectionId}, ${`senlo-task:${taskId}`}, 'open', 0, NULL, ${now}, ${now}
      WHERE ${notionAuthority(actor, now, false)}
        AND EXISTS (SELECT 1 FROM mail m WHERE m.id = ${mailId} AND m.organization_id = ${actor.organizationId})
        AND EXISTS (SELECT 1 FROM notion_mapping nm WHERE nm.id = ${mapping.id} AND nm.organization_id = ${actor.organizationId}
          AND nm.enabled = 1 AND nm.revision = ${mapping.revision})
      ON CONFLICT DO NOTHING`);
    const [bound] = await db
      .select()
      .from(notionTask)
      .where(
        and(
          eq(notionTask.organizationId, actor.organizationId),
          eq(notionTask.dataSourceId, mapping.dataSourceId),
          eq(notionTask.sourceIdentity, `mail:${mailId}`),
        ),
      )
      .limit(1);
    if (!bound) throw taskConflict();
    task = bound;
    if (task.activeAttemptId)
      return { receipt: await taskReceipt(env, actor, task.activeAttemptId, true) };
    if (
      task.state !== "open" ||
      task.pageId ||
      task.mailId !== mailId ||
      task.workspaceId !== mapping.workspaceId
    )
      throw taskConflict();
  }
  const snapshot = notionTaskSnapshotSchema.parse({
    title: input.title,
    notes: input.notes,
    projectId: input.projectId,
    assigneeIds: [...input.assigneeIds].sort(),
    dueDate: input.dueDate,
    workspaceId: mapping.workspaceId,
    dataSourceId: mapping.dataSourceId,
    mappingRevision: mapping.revision,
    sourceMailId: mailId,
    sourceUrl: new URL(
      appPath(actor.organizationId, "mail", mailId),
      notionAppOrigin(env, requestOrigin),
    ).href,
    reference: task.reference,
  });
  const payload: NotionStoredTaskPayload = {
      snapshot,
      fields: structuredClone(mapping.fields),
      schemaHash: mapping.schemaHash,
    },
    access = {
      connectionId: connection.id,
      workspaceId: mapping.workspaceId,
      generation: connection.tokenGeneration,
      revision: connection.revision,
    },
    claim = crypto.randomUUID(),
    now = Date.now();
  const pointer = retry
    ? sql`active_attempt_id = ${retry.row.id} AND ${retryable(retry)}`
    : sql`active_attempt_id IS NULL`;
  let lostReceipt = false;
  try {
    assertLiveService(env);
    await db.run(sql`INSERT INTO notion_task_attempt
      (id, organization_id, task_id, connection_id, mapping_id, mapping_revision, token_generation, initiated_by,
       state, revision, input_hash, payload, attempt_token, lease_until, page_id, evidence_page_ids, created_at, updated_at)
      SELECT ${input.id}, ${actor.organizationId}, ${task.id}, ${mapping.connectionId}, ${mapping.id}, ${mapping.revision},
        ${connection.tokenGeneration}, ${actor.userId}, 'preparing', 0, ${hash}, ${JSON.stringify(payload)}, ${claim},
        ${now + PREPARE_LEASE}, NULL, '[]', ${now}, ${now}
      WHERE ${liveContext(actor, mailId, mapping.id, payload, access, now)}
        AND EXISTS (SELECT 1 FROM notion_task WHERE id = ${task.id} AND organization_id = ${actor.organizationId}
          AND state = 'open' AND page_id IS NULL AND mail_id = ${mailId} AND ${pointer})
      ON CONFLICT DO NOTHING`);
    assertLiveService(env);
    await db
      .update(notionTask)
      .set({ activeAttemptId: input.id, updatedAt: now, revision: sql`${notionTask.revision} + 1` })
      .where(
        and(
          eq(notionTask.id, task.id),
          eq(notionTask.organizationId, actor.organizationId),
          sql`${pointer} AND ${notionTask.state} = 'open' AND ${notionTask.pageId} IS NULL`,
          liveContext(actor, mailId, mapping.id, payload, access, now),
          sql`EXISTS (SELECT 1 FROM notion_task_attempt a WHERE a.id = ${input.id} AND a.task_id = ${task.id}
          AND a.organization_id = ${actor.organizationId} AND a.attempt_token = ${claim} AND a.input_hash = ${hash} AND a.state = 'preparing')`,
        ),
      );
  } catch {
    assertLiveService(env);
    lostReceipt = true;
  }
  const row = await findTaskAttempt(db, actor.organizationId, input.id),
    current = await findTaskBinding(db, actor.organizationId, task.id);
  if (!row) {
    if (current?.activeAttemptId)
      return { receipt: await taskReceipt(env, actor, current.activeAttemptId, true) };
    throw unavailable();
  }
  if (row.inputHash !== hash || row.taskId !== task.id) throw taskConflict();
  if (lostReceipt) return { receipt: await taskReceipt(env, actor, row.id, true) };
  if (
    current?.activeAttemptId !== row.id ||
    row.attemptToken !== claim ||
    row.state !== "preparing"
  ) {
    if (row.attemptToken === claim) await cancelTaskPreparation(env, row, "cancelled");
    return { receipt: await taskReceipt(env, actor, current?.activeAttemptId ?? row.id, true) };
  }
  return { row };
}

async function recordPositive(env: AppBindings, row: TaskAttempt, pageId: string) {
  for (let n = 0; n < 2; n++) {
    assertLiveService(env);
    try {
      await acceptTaskWrite(env, row, pageId);
    } catch {
      assertLiveService(env);
    }
    const stored = await findTaskAttempt(createDb(env.DB), row.organizationId, row.id);
    if (
      stored &&
      ["created", "conflict"].includes(stored.state) &&
      (stored.pageId === pageId || stored.evidencePageIds.includes(pageId))
    )
      return;
  }
  await markTaskUnknown(env, row, "receipt_missing", [pageId]);
}

async function dispatch(
  env: AppBindings,
  actor: NotionActor,
  row: TaskAttempt,
  ports: NotionConnectionPorts,
) {
  if (!ports.provider) {
    await cancelTaskPreparation(env, row, "transport_unconfigured");
    return taskReceipt(env, actor, row.id);
  }
  let access: NotionAccess;
  try {
    if (!row.connectionId || !row.mappingId) throw unavailable();
    access = await preflightNotionTask(env, actor, ports, row.connectionId, row.payload);
  } catch (error) {
    assertLiveService(env);
    await cancelTaskPreparation(
      env,
      row,
      error instanceof NotionProviderError ? error.reason : "connection_unavailable",
    );
    return taskReceipt(env, actor, row.id);
  }
  assertLiveService(env);
  const db = createDb(env.DB),
    now = Date.now();
  let claimed: { id: string }[];
  try {
    claimed = await db
      .update(notionTaskAttempt)
      .set({
        state: "writing",
        startedAt: now,
        updatedAt: now,
        leaseUntil: now + WRITE_LEASE,
        tokenGeneration: access.generation,
        revision: sql`${notionTaskAttempt.revision} + 1`,
      })
      .where(
        and(
          eq(notionTaskAttempt.id, row.id),
          eq(notionTaskAttempt.organizationId, actor.organizationId),
          eq(notionTaskAttempt.state, "preparing"),
          eq(notionTaskAttempt.revision, row.revision),
          eq(notionTaskAttempt.attemptToken, row.attemptToken ?? ""),
          sql`${notionTaskAttempt.leaseUntil} > ${now}`,
          liveContext(
            actor,
            row.payload.snapshot.sourceMailId,
            row.mappingId!,
            row.payload,
            access,
            now,
          ),
          sql`EXISTS (SELECT 1 FROM notion_task t WHERE t.id = ${row.taskId} AND t.organization_id = ${actor.organizationId}
          AND t.active_attempt_id = ${row.id} AND t.state = 'open' AND t.page_id IS NULL AND t.mail_id = ${row.payload.snapshot.sourceMailId})`,
        ),
      )
      .returning({ id: notionTaskAttempt.id });
  } catch {
    assertLiveService(env);
    await markTaskUnknown(env, row, "receipt_missing");
    return taskReceipt(env, actor, row.id);
  }
  if (!claimed.length) {
    await cancelTaskPreparation(env, row, "authority_changed");
    return taskReceipt(env, actor, row.id);
  }
  let pageId: string;
  try {
    assertLiveService(env);
    const result = await ports.provider.createTask(access.accessToken, row.payload);
    assertLiveService(env);
    const parsed = notionId.safeParse(result.pageId);
    if (!parsed.success) throw new NotionProviderError("ambiguous_receipt", false);
    pageId = parsed.data;
  } catch (error) {
    assertLiveService(env);
    if (error instanceof NotionProviderError && error.definite) {
      await refuseTaskWrite(env, row, error.reason);
      if (error.reason === "provider_auth")
        await requireNotionReconnect(
          env,
          access.connectionId,
          actor.organizationId,
          access.generation,
        );
    } else
      await markTaskUnknown(
        env,
        row,
        error instanceof NotionProviderError ? error.reason : "provider_unavailable",
        error instanceof NotionProviderError ? error.observedPageIds : [],
      );
    return taskReceipt(env, actor, row.id);
  }
  await recordPositive(env, row, pageId);
  return taskReceipt(env, actor, row.id);
}

export async function createNotionTask(
  env: AppBindings,
  actor: NotionActor,
  mailId: string,
  input: unknown,
  ports: NotionConnectionPorts,
  requestOrigin?: string,
) {
  assertLiveService(env);
  const body = createNotionTaskInput.parse(input),
    result = await reserve(env, actor, mailId, body, undefined, requestOrigin);
  if (result.receipt) return result.receipt;
  return dispatch(env, actor, result.row, ports);
}
export async function retryNotionTask(
  env: AppBindings,
  actor: NotionActor,
  id: string,
  input: unknown,
  ports: NotionConnectionPorts,
  requestOrigin?: string,
) {
  assertLiveService(env);
  await assertNotionTaskActor(env, actor);
  const body = retryNotionTaskInput.parse(input),
    db = createDb(env.DB),
    row = await findTaskAttempt(db, actor.organizationId, id);
  if (!row) throw taskMissing();
  if (body.id === id) throw taskConflict();
  const task = await findTaskBinding(db, actor.organizationId, row.taskId);
  if (!task) throw taskMissing();
  const result = await reserve(
    env,
    actor,
    task.sourceMailId,
    body,
    {
      row,
      task,
      revision: body.revision,
    },
    requestOrigin,
  );
  if (result.receipt) return result.receipt;
  return dispatch(env, actor, result.row, ports);
}

export async function reconcileNotionTask(
  env: AppBindings,
  actor: NotionActor,
  id: string,
  revision: number,
  ports: NotionConnectionPorts,
) {
  assertLiveService(env);
  await assertNotionTaskActor(env, actor);
  const db = createDb(env.DB),
    row = await findTaskAttempt(db, actor.organizationId, id);
  if (!row) throw taskMissing();
  await expireTaskAttempt(env, row);
  const current = await findTaskAttempt(db, actor.organizationId, id),
    task = await findTaskBinding(db, actor.organizationId, row.taskId);
  if (!current || !task) throw taskMissing();
  if (current.revision !== revision) throw taskConflict();
  if (
    current.state !== "unknown" ||
    current.leaseUntil > Date.now() ||
    task.state !== "open" ||
    task.activeAttemptId !== id
  )
    return taskReceipt(env, actor, id, true);
  if (!ports.provider) throw unavailable();
  const access = await notionAccess(env, actor, ports);
  if (access.workspaceId !== current.payload.snapshot.workspaceId) throw taskConflict();
  const now = Date.now();
  // Reconciliation is a read. Its lease prevents needless simultaneous queries;
  // positive evidence remains publishable after revocation or lease expiry.
  const claimed = await db
    .update(notionTaskAttempt)
    .set({ leaseUntil: now + WRITE_LEASE, revision: current.revision + 1, updatedAt: now })
    .where(
      and(
        eq(notionTaskAttempt.id, id),
        eq(notionTaskAttempt.organizationId, actor.organizationId),
        eq(notionTaskAttempt.state, "unknown"),
        eq(notionTaskAttempt.revision, revision),
        sql`${notionTaskAttempt.leaseUntil} <= ${now}`,
        notionAuthority(actor, now, false),
        sql`EXISTS (SELECT 1 FROM notion_task t WHERE t.id = ${current.taskId} AND t.organization_id = ${actor.organizationId}
        AND t.active_attempt_id = ${current.id} AND t.state = 'open' AND t.page_id IS NULL)`,
        sql`EXISTS (SELECT 1 FROM notion_connection nc WHERE nc.id = ${access.connectionId} AND nc.organization_id = ${actor.organizationId}
        AND nc.workspace_id = ${access.workspaceId} AND nc.state = 'active' AND nc.refresh_state = 'idle'
        AND nc.token_generation = ${access.generation} AND nc.revision = ${access.revision})`,
      ),
    )
    .returning({ id: notionTaskAttempt.id });
  if (!claimed.length) return taskReceipt(env, actor, id, true);
  assertLiveService(env);
  let found: Awaited<ReturnType<NonNullable<NotionConnectionPorts["provider"]>["findTask"]>>;
  try {
    found = await ports.provider.findTask(access.accessToken, current.payload);
  } catch {
    assertLiveService(env);
    found = { pageIds: [], complete: false, reason: "provider_unavailable" };
  }
  assertLiveService(env);
  const ids = [...new Set(found.pageIds.map((page) => notionId.parse(page)))];
  if (
    ids.length === 1 &&
    found.complete &&
    current.evidencePageIds.every((page) => page === ids[0])
  )
    await recordPositive(env, current, ids[0]!);
  else {
    await markTaskUnknown(
      env,
      current,
      ids.length > 1
        ? "multiple_matches"
        : (found.reason ?? (ids.length ? "ambiguous_receipt" : "receipt_missing")),
      ids,
    );
    if (found.reason === "provider_auth")
      await requireNotionReconnect(
        env,
        access.connectionId,
        actor.organizationId,
        access.generation,
      );
  }
  return taskReceipt(env, actor, id);
}
