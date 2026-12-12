/**
 * Scheduled send and undo send (ADR 0218). Snooze is retired (ADR 0250).
 *
 * A held send locks a saved draft as `delivery_state = 'scheduled'` with the
 * intent id that becomes its send attempt. A delayed queue job claims it when
 * due; the minute cron claims any the queue missed. The claim is the normal
 * fenced send (`sendOwnedDraft` with `held`), so cancel and dispatch race on
 * one conditional update and only one of them wins. Undo send is a held send a
 * few seconds out.
 */
import { and, eq, lte, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { LATER_MAX_MS, sendableDraftInput } from "../core/contracts/mail.ts";
import type { Database } from "./db/client.ts";
import { createDb } from "./db/client.ts";
import { mail, user } from "./db/schema/index.ts";
import { createEmailSender, type EmailSender } from "./email/index.ts";
import type { AppBindings } from "./env.ts";
import { findSendAttempt } from "./mail-send-attempts.ts";
import { sendOwnedDraft } from "./mail-send.ts";
import { ownedMail } from "./mail-service.ts";
import { errorSummary, type Logger } from "./observability/log.ts";
import { SENDING_STOPPED, sendingStopped } from "./operator-restrictions.ts";
import { assertLiveService } from "./recovery-mode.ts";

/** Cloudflare Queues delay a message by at most 12 hours; the cron covers later sends. */
const QUEUE_MAX_DELAY_SECONDS = 12 * 60 * 60;
/** A held send due within this window may start; clocks and queue delays are coarse. */
const DUE_SLACK_MS = 1000;

function laterThan(now: number, at: number, what: string) {
  if (at > now + LATER_MAX_MS)
    throw new HTTPException(422, { message: `Pick a ${what} within a year.` });
}

/** Holds a saved, sendable draft. Replaying the same intent returns the held draft. */
export async function scheduleDraft(
  env: AppBindings,
  db: Database,
  organizationId: string,
  id: string,
  actor: { id: string; emailVerified: boolean },
  input: { intentId: string; revision: number; sendAt: number },
  options: { now?: number; log?: Logger } = {},
) {
  assertLiveService(env);
  const now = options.now ?? Date.now();
  const current = await ownedMail(db, organizationId, id);
  if (current.scheduledSendIntent === input.intentId) return current;
  const attempt = await findSendAttempt(db, organizationId, input.intentId);
  if (attempt) {
    if (attempt.mailId !== id)
      throw new HTTPException(409, { message: "This send request belongs to another draft." });
    return current;
  }
  if (
    current.folder !== "drafts" ||
    current.deliveryState !== "idle" ||
    current.sendRevision !== input.revision
  )
    throw new HTTPException(409, {
      message: "Draft changed. Refresh before sending.",
    });
  laterThan(now, input.sendAt, "send time");
  if (await sendingStopped(env.DB, organizationId))
    throw new HTTPException(403, { message: SENDING_STOPPED });
  if (env.APP_ENV !== "development" && !actor.emailVerified)
    throw new HTTPException(403, { message: "Verify your account email before sending." });
  if (!sendableDraftInput.safeParse(current).success)
    throw new HTTPException(422, {
      message:
        "Add valid recipients, a subject and a message before sending (at most 50 recipients).",
    });
  // A time in the past means "now": undo send with clock skew, or a stale picker.
  const sendAt = Math.max(input.sendAt, now);
  const [message] = await db
    .update(mail)
    .set({
      deliveryState: "scheduled",
      scheduledSendAt: sendAt,
      scheduledSendIntent: input.intentId,
      scheduledBy: actor.id,
      scheduledSendError: null,
      sendRevision: sql`${mail.sendRevision} + 1`,
    })
    .where(
      and(
        eq(mail.id, id),
        eq(mail.organizationId, organizationId),
        eq(mail.folder, "drafts"),
        eq(mail.deliveryState, "idle"),
        eq(mail.sendRevision, input.revision),
        sql`NOT EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.id = ${input.intentId})`,
      ),
    )
    .returning();
  if (!message) {
    const latest = await ownedMail(db, organizationId, id);
    if (latest.scheduledSendIntent === input.intentId) return latest;
    throw new HTTPException(409, { message: "Draft changed. Refresh before sending." });
  }
  await queueHeldSend(env, organizationId, id, sendAt - now, options.log);
  return message;
}

export async function queueHeldSend(
  env: AppBindings,
  organizationId: string,
  mailId: string,
  delayMs: number,
  log?: Logger,
) {
  const delaySeconds = Math.max(0, Math.ceil(delayMs / 1000));
  if (delaySeconds > QUEUE_MAX_DELAY_SECONDS || !env.MAIL_JOBS) return false;
  try {
    await env.MAIL_JOBS.send(
      { kind: "held_send", organizationId, mailId },
      { contentType: "json", delaySeconds },
    );
    return true;
  } catch (error) {
    log?.warn("mail.held_send_enqueue_failed", errorSummary(error));
    return false;
  }
}

/** Returns a held send to Drafts. Refused once the send was claimed. */
export async function cancelHeldSend(db: Database, organizationId: string, id: string) {
  const [message] = await db
    .update(mail)
    .set({
      deliveryState: "idle",
      scheduledSendAt: null,
      scheduledSendIntent: null,
      scheduledBy: null,
      scheduledSendError: null,
      sendRevision: sql`${mail.sendRevision} + 1`,
    })
    .where(
      and(
        eq(mail.id, id),
        eq(mail.organizationId, organizationId),
        eq(mail.folder, "drafts"),
        eq(mail.deliveryState, "scheduled"),
      ),
    )
    .returning();
  if (message) return message;
  const current = await ownedMail(db, organizationId, id);
  if (current.folder === "drafts" && current.deliveryState === "idle") return current;
  throw new HTTPException(409, { message: "Too late to undo. This message is already sending." });
}

/** Moves a held send's time to now and claims it in this request. */
export async function sendHeldNow(
  env: AppBindings,
  organizationId: string,
  id: string,
  options: {
    capture?: EmailSender;
    waitUntil?: (task: Promise<unknown>) => void;
    log?: Logger;
  } = {},
) {
  const db = createDb(env.DB);
  const now = Date.now();
  await db
    .update(mail)
    .set({ scheduledSendAt: now })
    .where(
      and(
        eq(mail.id, id),
        eq(mail.organizationId, organizationId),
        eq(mail.deliveryState, "scheduled"),
      ),
    );
  await dispatchHeldSend(env, organizationId, id, { ...options, now });
  return ownedMail(db, organizationId, id);
}

/**
 * Claims one due held send as its scheduler. A refusal before the claim (the
 * draft became unsendable, authority or membership ended, sending stopped)
 * returns it to Drafts with the reason; nothing reached the provider.
 */
export async function dispatchHeldSend(
  env: AppBindings,
  organizationId: string,
  id: string,
  options: {
    now?: number;
    capture?: EmailSender;
    waitUntil?: (task: Promise<unknown>) => void;
    log?: Logger;
  } = {},
) {
  assertLiveService(env);
  const db = createDb(env.DB);
  const now = options.now ?? Date.now();
  const [row] = await db
    .select()
    .from(mail)
    .where(and(eq(mail.id, id), eq(mail.organizationId, organizationId)))
    .limit(1);
  if (!row || row.deliveryState !== "scheduled" || !row.scheduledSendIntent) return "gone";
  if ((row.scheduledSendAt ?? 0) > now + DUE_SLACK_MS) {
    // Early (a moved time or a coarse queue delay): wait for the next job or the cron.
    await queueHeldSend(env, organizationId, id, row.scheduledSendAt! - now, options.log);
    return "early";
  }
  const intentId = row.scheduledSendIntent;
  const [actor] = row.scheduledBy
    ? await db
        .select({ id: user.id, emailVerified: user.emailVerified })
        .from(user)
        .where(eq(user.id, row.scheduledBy))
        .limit(1)
    : [];
  try {
    if (!actor) throw new HTTPException(403, { message: "The person who scheduled this left." });
    const receipt = await sendOwnedDraft(
      env,
      db,
      organizationId,
      id,
      actor,
      options.capture ?? createEmailSender(env),
      { intentId, revision: row.sendRevision },
      { held: true, waitUntil: options.waitUntil },
    );
    options.log?.info("mail.held_send_dispatched", { sendAttemptState: receipt.attempt.state });
    return receipt.attempt.state === "not_accepted" ? "returned" : "sent";
  } catch (error) {
    if (!(error instanceof HTTPException) || error.status >= 500) throw error;
    // A cancel or a parallel dispatch may have won; only a still-held draft returns.
    await db
      .update(mail)
      .set({
        deliveryState: "idle",
        scheduledSendIntent: null,
        scheduledBy: null,
        scheduledSendError: error.message.slice(0, 300),
        sendRevision: sql`${mail.sendRevision} + 1`,
      })
      .where(
        and(
          eq(mail.id, id),
          eq(mail.organizationId, organizationId),
          eq(mail.deliveryState, "scheduled"),
          eq(mail.scheduledSendIntent, intentId),
        ),
      );
    options.log?.warn("mail.held_send_returned", { status: error.status });
    return "returned";
  }
}

/** Minute cron safety net: claims held sends the queue has not. */
export async function dispatchDueHeldSends(
  env: AppBindings,
  options: {
    limit?: number;
    now?: number;
    log?: Logger;
    waitUntil?: (task: Promise<unknown>) => void;
  } = {},
) {
  const db = createDb(env.DB);
  const now = options.now ?? Date.now();
  const due = await db
    .select({ id: mail.id, organizationId: mail.organizationId })
    .from(mail)
    .where(
      and(
        eq(mail.deliveryState, "scheduled"),
        lte(mail.scheduledSendAt, now + DUE_SLACK_MS),
        // The partial index covers only held rows; an unset time is never due.
        sql`${mail.scheduledSendAt} IS NOT NULL`,
      ),
    )
    .orderBy(mail.scheduledSendAt)
    .limit(Math.min(options.limit ?? 10, 20));
  let sent = 0;
  for (const row of due) {
    try {
      if ((await dispatchHeldSend(env, row.organizationId, row.id, options)) === "sent") sent++;
    } catch (error) {
      options.log?.error("mail.held_send_failed", errorSummary(error));
    }
  }
  return { due: due.length, sent };
}
