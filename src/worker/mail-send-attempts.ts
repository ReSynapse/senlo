import { EMAIL_ATTACHMENT_LIMIT } from "../core/contracts/attachments.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createDb, type Database } from "./db/client.ts";
import { mail, mailSendAttempt } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { ownedMail } from "./mail-service.ts";
import { contentDigest } from "./mail-transfer.ts";
import { DAY_MS, SERVICE_POLICY } from "../core/contracts/service-policy.ts";

type Attempt = typeof mailSendAttempt.$inferSelect;
type Message = typeof mail.$inferSelect;
export const sendConflict = () =>
  new HTTPException(409, {
    message: "Delivery or draft changed. Refresh its receipt before acting again.",
  });
export function actorAuthority(
  orgId: string,
  actorId: string,
  options: { admin?: boolean; verified?: boolean } = {},
) {
  return sql`EXISTS (SELECT 1 FROM member a JOIN user u ON u.id = a.user_id
    WHERE a.organization_id = ${orgId} AND a.user_id = ${actorId}
    AND (${options.verified ? 1 : 0} = 0 OR u.email_verified = 1)
    AND (${options.admin ? 1 : 0} = 0 OR instr(',' || a.role || ',', ',owner,') > 0 OR instr(',' || a.role || ',', ',admin,') > 0))`;
}
export function publicSendAttempt(row: Attempt) {
  return {
    ...row,
    canReviewAccepted: row.state === "unknown" || row.state === "conflict",
    canReviewNotAccepted: row.state === "unknown" && row.acceptanceSource !== "provider",
  };
}
export async function findSendAttempt(db: Database, orgId: string, id: string) {
  const [row] = await db
    .select()
    .from(mailSendAttempt)
    .where(and(eq(mailSendAttempt.id, id), eq(mailSendAttempt.organizationId, orgId)))
    .limit(1);
  return row ?? null;
}
export async function ownedSendAttempt(db: Database, orgId: string, id: string) {
  const row = await findSendAttempt(db, orgId, id);
  if (!row) throw new HTTPException(404, { message: "Send attempt not found." });
  return row;
}
export async function sendReceipt(db: Database, orgId: string, id: string) {
  const row = await ownedSendAttempt(db, orgId, id);
  const [message] = row.mailId
    ? await db
        .select()
        .from(mail)
        .where(and(eq(mail.id, row.mailId), eq(mail.organizationId, orgId)))
        .limit(1)
    : [];
  return { attempt: publicSendAttempt(row), message: message ?? null };
}
export async function sendSnapshot(message: Message, payload?: unknown) {
  return {
    from: message.from,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    attachmentRevision: message.attachmentRevision,
    revision: message.sendRevision,
    payloadHash: await contentDigest(
      new TextEncoder().encode(
        JSON.stringify(
          payload ?? {
            from: message.from,
            to: message.to,
            cc: message.cc,
            bcc: message.bcc,
            subject: message.subject,
            text: message.text,
            ...(message.signatureLogoUrl ? { signatureLogoUrl: message.signatureLogoUrl } : {}),
            replyTo: message.replyTo,
            inReplyTo: message.inReplyTo,
            references: message.references,
            attachmentRevision: message.attachmentRevision,
          },
        ),
      ),
    ),
  };
}
const activeMail = (
  row: Attempt,
) => sql`EXISTS (SELECT 1 FROM mail m WHERE m.id = ${row.mailId} AND m.organization_id = ${row.organizationId}
  AND m.active_send_attempt_id = ${row.id} AND m.folder = 'drafts' AND m.delivery_state IN ('sending','uncertain'))`;
/** Positive receipts are retained even after lease expiry or operator review.
 * A contradictory late receipt belongs to its old attempt, never newer content. */
export async function acceptSendAttempt(
  env: AppBindings,
  row: Attempt,
  token: string,
  providerId: string | null,
  rfcId: string | null,
  now = Date.now(),
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    conflict = sql`(${mailSendAttempt.state} IN ('not_accepted','conflict') OR (${mailSendAttempt.state} != 'accepted' AND NOT ${activeMail(row)}))`;
  await db.batch([
    db
      .update(mailSendAttempt)
      .set({
        state: sql`CASE WHEN ${conflict} THEN 'conflict' ELSE 'accepted' END`,
        reason: sql`CASE WHEN ${conflict} THEN 'late_acceptance_conflict' ELSE NULL END`,
        providerMessageId: providerId,
        rfcMessageId: rfcId,
        acceptanceSource: "provider",
        leaseUntil: 0,
        updatedAt: now,
        revision: sql`${mailSendAttempt.revision} + 1`,
      })
      .where(
        and(
          eq(mailSendAttempt.id, row.id),
          eq(mailSendAttempt.organizationId, row.organizationId),
          eq(mailSendAttempt.attemptToken, token),
        ),
      ),
    db
      .update(mail)
      .set({
        folder: "sent",
        originFolder: "sent",
        deliveryState: "sent",
        providerMessageId: providerId,
        rfcMessageId: rfcId,
        receivedAt: new Date(now).toISOString(),
        sendRevision: sql`${mail.sendRevision} + 1`,
      })
      .where(
        and(
          eq(mail.organizationId, row.organizationId),
          eq(mail.activeSendAttemptId, row.id),
          eq(mail.folder, "drafts"),
          inArray(mail.deliveryState, ["sending", "uncertain"]),
          sql`EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.id = ${row.id} AND a.organization_id = ${row.organizationId} AND a.state = 'accepted' AND a.attempt_token = ${token})`,
        ),
      ),
    db
      .update(mail)
      .set({ providerMessageId: providerId, rfcMessageId: rfcId })
      .where(
        and(
          eq(mail.organizationId, row.organizationId),
          eq(mail.activeSendAttemptId, row.id),
          eq(mail.deliveryState, "sent"),
          sql`EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.id = ${row.id} AND a.organization_id = ${row.organizationId} AND a.state = 'accepted' AND a.attempt_token = ${token})`,
        ),
      ),
  ]);
}
export async function unknownSendAttempt(
  env: AppBindings,
  row: Attempt,
  token: string,
  reason: string,
  now = Date.now(),
) {
  assertLiveService(env);
  const db = createDb(env.DB);
  await db.batch([
    db
      .update(mailSendAttempt)
      .set({
        state: "unknown",
        reason,
        leaseUntil: 0,
        updatedAt: now,
        revision: sql`${mailSendAttempt.revision} + 1`,
      })
      .where(
        and(
          eq(mailSendAttempt.id, row.id),
          eq(mailSendAttempt.organizationId, row.organizationId),
          eq(mailSendAttempt.state, "sending"),
          eq(mailSendAttempt.attemptToken, token),
        ),
      ),
    db
      .update(mail)
      .set({ deliveryState: "uncertain" })
      .where(
        and(
          eq(mail.organizationId, row.organizationId),
          eq(mail.activeSendAttemptId, row.id),
          eq(mail.deliveryState, "sending"),
          sql`EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.id = ${row.id} AND a.organization_id = ${row.organizationId} AND a.state = 'unknown')`,
        ),
      ),
  ]);
}
/** A confirmed refusal releases the exact claim and leaves its files in the draft. */
export async function refuseSendAttempt(
  env: AppBindings,
  row: Attempt,
  token: string,
  reason: "sending_stopped" | "provider_attachment_limit",
  held = false,
) {
  assertLiveService(env);
  const now = Date.now(),
    db = createDb(env.DB),
    stop = sql`EXISTS (SELECT 1 FROM operator_restriction r WHERE r.kind = 'sending_stop' AND r.subject_id = ${row.organizationId} AND r.lifted_at IS NULL)`;
  const [refused] = await db.batch([
    db
      .update(mailSendAttempt)
      .set({
        state: "not_accepted",
        reason,
        leaseUntil: 0,
        updatedAt: now,
        revision: sql`${mailSendAttempt.revision} + 1`,
      })
      .where(
        and(
          eq(mailSendAttempt.id, row.id),
          eq(mailSendAttempt.organizationId, row.organizationId),
          eq(mailSendAttempt.state, "sending"),
          eq(mailSendAttempt.attemptToken, token),
          reason === "sending_stopped" ? stop : undefined,
        ),
      )
      .returning({ id: mailSendAttempt.id }),
    db
      .update(mail)
      .set({
        deliveryState: "idle",
        activeSendAttemptId: null,
        ...(held && reason === "provider_attachment_limit"
          ? { scheduledSendError: EMAIL_ATTACHMENT_LIMIT }
          : {}),
        sendRevision: sql`${mail.sendRevision} + 1`,
      })
      .where(
        and(
          eq(mail.organizationId, row.organizationId),
          eq(mail.activeSendAttemptId, row.id),
          eq(mail.folder, "drafts"),
          eq(mail.deliveryState, "sending"),
          sql`EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.id = ${row.id} AND a.organization_id = ${row.organizationId} AND a.state = 'not_accepted' AND a.reason = ${reason} AND a.attempt_token = ${token})`,
        ),
      ),
  ]);
  return refused.length > 0;
}
/** Expiration only. This function never dispatches or queues native mail. */
export async function expireSendAttempts(
  env: AppBindings,
  options: { now?: number; limit?: number } = {},
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    now = options.now ?? Date.now();
  const rows = await db
    .select()
    .from(mailSendAttempt)
    .where(and(eq(mailSendAttempt.state, "sending"), lte(mailSendAttempt.leaseUntil, now)))
    .orderBy(asc(mailSendAttempt.leaseUntil), asc(mailSendAttempt.id))
    .limit(Math.max(1, Math.min(50, options.limit ?? 20)));
  for (const row of rows)
    if (row.attemptToken)
      await unknownSendAttempt(env, row, row.attemptToken, "lease_expired_sending", now);
  return { processed: rows.length };
}
export async function listSendAttempts(
  db: Database,
  orgId: string,
  mailId: string,
  cursor?: string,
) {
  await ownedMail(db, orgId, mailId);
  if (cursor && (await ownedSendAttempt(db, orgId, cursor)).mailId !== mailId)
    throw new HTTPException(404);
  const rows = await db
    .select()
    .from(mailSendAttempt)
    .where(
      and(
        eq(mailSendAttempt.organizationId, orgId),
        eq(mailSendAttempt.mailId, mailId),
        cursor ? gt(mailSendAttempt.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(mailSendAttempt.id))
    .limit(51);
  return {
    attempts: rows.slice(0, 50).map(publicSendAttempt),
    nextCursor: rows.length > 50 ? rows[49]!.id : null,
  };
}
export async function reviewSendAttempt(
  env: AppBindings,
  orgId: string,
  id: string,
  actorId: string,
  input: { revision: number; outcome: "accepted" | "not_accepted" },
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    row = await ownedSendAttempt(db, orgId, id),
    now = Date.now(),
    visible = publicSendAttempt(row);
  if (
    row.revision !== input.revision ||
    !(input.outcome === "accepted" ? visible.canReviewAccepted : visible.canReviewNotAccepted)
  )
    throw sendConflict();
  const state = input.outcome === "accepted" ? "accepted" : "not_accepted";
  const [saved] = await db.batch([
    db
      .update(mailSendAttempt)
      .set({
        state,
        reviewOutcome: input.outcome,
        reviewedBy: actorId,
        reviewedAt: now,
        updatedAt: now,
        leaseUntil: 0,
        acceptanceSource:
          input.outcome === "accepted" ? (row.acceptanceSource ?? "operator") : null,
        reason:
          input.outcome === "accepted"
            ? "operator_confirmed_accepted"
            : "operator_confirmed_not_accepted",
        revision: input.revision + 1,
      })
      .where(
        and(
          eq(mailSendAttempt.id, id),
          eq(mailSendAttempt.organizationId, orgId),
          eq(mailSendAttempt.revision, input.revision),
          eq(mailSendAttempt.state, row.state),
          actorAuthority(orgId, actorId, { admin: true }),
        ),
      )
      .returning(),
    db
      .update(mail)
      .set(
        input.outcome === "accepted"
          ? {
              folder: "sent",
              originFolder: "sent",
              deliveryState: "sent",
              providerMessageId: row.providerMessageId,
              rfcMessageId: row.rfcMessageId,
              receivedAt:
                row.startedAt === null
                  ? sql`${mail.receivedAt}`
                  : new Date(row.startedAt).toISOString(),
              sendRevision: sql`${mail.sendRevision} + 1`,
            }
          : {
              deliveryState: "idle",
              activeSendAttemptId: null,
              sendRevision: sql`${mail.sendRevision} + 1`,
            },
      )
      .where(
        and(
          eq(mail.organizationId, orgId),
          eq(mail.activeSendAttemptId, id),
          eq(mail.folder, "drafts"),
          inArray(mail.deliveryState, ["sending", "uncertain"]),
          sql`EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.id = ${id} AND a.organization_id = ${orgId} AND a.revision = ${input.revision + 1} AND a.state = ${state} AND a.reviewed_by = ${actorId})`,
        ),
      ),
  ]);
  if (!saved.length) throw sendConflict();
  return sendReceipt(db, orgId, id);
}
export async function adoptUnknownSendAttempt(
  env: AppBindings,
  orgId: string,
  mailId: string,
  actorId: string,
  intentId: string,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    current = await ownedMail(db, orgId, mailId),
    existing = await findSendAttempt(db, orgId, intentId);
  if (existing) {
    if (existing.mailId !== mailId) throw sendConflict();
    return sendReceipt(db, orgId, intentId);
  }
  if (
    current.activeSendAttemptId ||
    current.folder !== "drafts" ||
    !["sending", "uncertain"].includes(current.deliveryState)
  )
    throw sendConflict();
  const snapshot = await sendSnapshot(current),
    now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO mail_send_attempt (id,organization_id,mail_id,mailbox_id,origin,state,created_at,updated_at,snapshot,reason,provider_message_id,rfc_message_id)
      SELECT ?,?,?,?,?, 'unknown',?,?,?, 'legacy_acceptance_unknown',m.provider_message_id,m.rfc_message_id FROM mail m
      WHERE m.id = ? AND m.organization_id = ? AND m.folder = 'drafts' AND m.delivery_state IN ('sending','uncertain') AND m.active_send_attempt_id IS NULL AND m.send_revision = ?
      AND EXISTS (SELECT 1 FROM member a WHERE a.organization_id = ? AND a.user_id = ? AND (instr(','||a.role||',',',owner,') > 0 OR instr(','||a.role||',',',admin,') > 0))
      ON CONFLICT(id) DO NOTHING`).bind(
      intentId,
      orgId,
      mailId,
      current.mailboxId,
      current.source === "import" ? "restored" : "legacy",
      now,
      now,
      JSON.stringify(snapshot),
      mailId,
      orgId,
      current.sendRevision,
      orgId,
      actorId,
    ),
    env.DB.prepare(`UPDATE mail SET active_send_attempt_id = ?, delivery_state = 'uncertain', send_revision = send_revision + 1
      WHERE id = ? AND organization_id = ? AND active_send_attempt_id IS NULL AND send_revision = ?
      AND EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.id = ? AND a.organization_id = ? AND a.mail_id = ? AND a.state = 'unknown')`).bind(
      intentId,
      mailId,
      orgId,
      current.sendRevision,
      intentId,
      orgId,
      mailId,
    ),
  ]);
  const row = await findSendAttempt(db, orgId, intentId);
  if (!row || (await ownedMail(db, orgId, mailId)).activeSendAttemptId !== intentId)
    throw sendConflict();
  return sendReceipt(db, orgId, intentId);
}

/** Rows removed per nightly run; the next night continues. */
export const SEND_RECORD_SWEEP_LIMIT = 1000;
/** Send records of messages deleted forever (mail_id is NULL) keep only the
 * sender, message IDs and a payload hash. Once settled and older than the
 * retention period, nothing reads them: the workspace quota counts the last
 * day, the account quota has its own ledger (public_send_usage) and a send
 * claim needs its draft. Unknown and conflict records stay for review. */
export async function sweepDeletedMailSendRecords(env: AppBindings, now = Date.now()) {
  assertLiveService(env);
  const cutoff = now - SERVICE_POLICY.deletedMailSendRecordRetentionDays * DAY_MS;
  const expired = `mail_id IS NULL AND state IN ('accepted','not_accepted')
    AND created_at<=?1 AND updated_at<=?1`;
  const removed = await env.DB.prepare(
    `DELETE FROM mail_send_attempt WHERE id IN
      (SELECT id FROM mail_send_attempt WHERE ${expired} ORDER BY created_at LIMIT ?2)
     AND ${expired} RETURNING id`,
  )
    .bind(cutoff, SEND_RECORD_SWEEP_LIMIT)
    .all();
  return removed.results.length;
}
