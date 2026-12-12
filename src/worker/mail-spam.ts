import { assertLiveService } from "./recovery-mode.ts";
import { and, desc, eq, exists, sql, type SQL } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import { BLOCKED_SENDERS_LIMIT, type setMailSpam } from "../core/contracts/mail-spam.ts";
import { createDb, type Database } from "./db/client.ts";
import { forwardDelivery, mail, mailSenderRule, member } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { ownedMail } from "./mail-service.ts";

/** Cancels every automatic-forwarding copy of a quarantined source that has
 * not reached the provider, and fences the rest permanently. `guard` binds the
 * statement to the actor's current authority (membership for manual changes). */
export function spamForwardBlock(
  db: Database,
  orgId: string,
  id: string,
  now: number,
  guard?: SQL,
) {
  // Keep sending/unknown/accepted receipts intact. The durable fence still
  // prevents their later refusal, lease recovery or operator review from
  // reviving an old automatic delivery after Not spam is chosen.
  const cancellable = sql`(${forwardDelivery.state} IN ('classifying', 'held', 'pending', 'retry') OR (${forwardDelivery.state} = 'processing' AND ${forwardDelivery.phase} = 'preparing'))`;
  return db
    .update(forwardDelivery)
    .set({
      spamBlocked: true,
      state: sql`CASE WHEN ${cancellable} THEN 'cancelled' ELSE ${forwardDelivery.state} END`,
      phase: sql`CASE WHEN ${cancellable} THEN 'idle' ELSE ${forwardDelivery.phase} END`,
      reason: sql`CASE WHEN ${cancellable} THEN 'spam_quarantine' ELSE ${forwardDelivery.reason} END`,
      attemptToken: sql`CASE WHEN ${cancellable} THEN NULL ELSE ${forwardDelivery.attemptToken} END`,
      leaseUntil: sql`CASE WHEN ${cancellable} THEN 0 ELSE ${forwardDelivery.leaseUntil} END`,
      revision: sql`${forwardDelivery.revision} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(forwardDelivery.organizationId, orgId),
        eq(forwardDelivery.mailId, id),
        eq(forwardDelivery.spamBlocked, false),
        guard,
        exists(
          db
            .select({ id: mail.id })
            .from(mail)
            .where(
              and(
                eq(mail.id, id),
                eq(mail.organizationId, orgId),
                eq(mail.originFolder, "inbox"),
                eq(mail.deliveryState, "idle"),
                eq(mail.spamVerdict, "spam"),
              ),
            ),
        ),
      ),
    );
}

/** The automatic filter only moves a never-classified incoming copy that is
 * still in Inbox; any human verdict or folder move made meanwhile wins. */
export function automaticSpamStatements(db: Database, orgId: string, id: string, now: number) {
  return [
    db
      .update(mail)
      .set({
        folder: "spam",
        spamVerdict: "spam",
        spamSource: "automatic",
        spamRevision: sql`${mail.spamRevision} + 1`,
        spamClassifiedAt: new Date(now).toISOString(),
      })
      .where(
        and(
          eq(mail.id, id),
          eq(mail.organizationId, orgId),
          eq(mail.source, "inbound"),
          eq(mail.originFolder, "inbox"),
          eq(mail.deliveryState, "idle"),
          eq(mail.folder, "inbox"),
          eq(mail.spamVerdict, "unknown"),
          eq(mail.spamSource, "none"),
        ),
      ),
    spamForwardBlock(db, orgId, id, now),
  ] as const;
}

/** A verdict applies to this retained incoming copy. On DMARC-pass mail it is
 * also remembered for the exact From address in this workspace (ADR 0165);
 * raw headers, AI categories and forwardability never establish a verdict. */
export async function setSpamVerdict(
  env: AppBindings,
  orgId: string,
  userId: string,
  id: string,
  input: z.infer<typeof setMailSpam.body>,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    current = await ownedMail(db, orgId, id);
  if (
    current.originFolder !== "inbox" ||
    current.deliveryState !== "idle" ||
    // `archive` is retired (ADR 0250); a straggler may still be classified.
    !["inbox", "archive", "trash", "spam"].includes(current.folder)
  )
    throw new HTTPException(409, {
      message: "Only incoming copies with resolved delivery can be classified as spam.",
    });
  if (current.spamRevision !== input.revision)
    throw new HTTPException(409, {
      message: "Spam classification changed. Refresh and try again.",
    });
  const now = Date.now(),
    membership = exists(
      db
        .select({ id: member.id })
        .from(member)
        .where(and(eq(member.organizationId, orgId), eq(member.userId, userId))),
    );
  const update = db
    .update(mail)
    .set({
      folder: input.verdict === "spam" ? "spam" : "inbox",
      spamVerdict: input.verdict,
      spamSource: "manual",
      spamRevision: sql`${mail.spamRevision} + 1`,
      spamClassifiedAt: new Date(now).toISOString(),
    })
    .where(
      and(
        eq(mail.id, id),
        eq(mail.organizationId, orgId),
        eq(mail.originFolder, "inbox"),
        eq(mail.deliveryState, "idle"),
        eq(mail.folder, current.folder),
        eq(mail.spamRevision, input.revision),
        membership,
      ),
    )
    .returning();
  const block = spamForwardBlock(db, orgId, id, now, membership);
  const [updated] = input.verdict === "spam" ? await db.batch([update, block]) : [await update];
  const message = updated[0];
  if (!message)
    throw new HTTPException(409, {
      message: "Message or workspace access changed. Refresh before classifying it.",
    });
  const sender = senderKey(message.from);
  if (message.source !== "inbound" || message.senderDmarc !== "pass" || !sender)
    return { message, senderRule: null };
  const verdict = input.verdict === "spam" ? ("block" as const) : ("allow" as const);
  // The latest explicit choice for this authenticated sender wins.
  await db
    .insert(mailSenderRule)
    .values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      sender,
      verdict,
      updatedBy: userId,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [mailSenderRule.organizationId, mailSenderRule.sender],
      set: { verdict, updatedBy: userId, updatedAt: now },
    });
  return { message, senderRule: verdict };
}

/** Exact, lower-cased From address; anything without one local@domain is not remembered. */
export function senderKey(address: string) {
  const value = address.trim().toLowerCase();
  const at = value.lastIndexOf("@");
  return at > 0 && at < value.length - 1 && value.length <= 320 && !/\s/.test(value) ? value : null;
}

/** This workspace's blocked senders, newest first. */
export function listSenderBlocks(db: Database, orgId: string) {
  return db
    .select({
      id: mailSenderRule.id,
      sender: mailSenderRule.sender,
      updatedAt: mailSenderRule.updatedAt,
    })
    .from(mailSenderRule)
    .where(and(eq(mailSenderRule.organizationId, orgId), eq(mailSenderRule.verdict, "block")))
    .orderBy(desc(mailSenderRule.updatedAt), desc(mailSenderRule.id))
    .limit(BLOCKED_SENDERS_LIMIT);
}

/** Forgets one block of this workspace, so later mail from that sender is
 * filtered as usual; another workspace's block or an allow rule is not found. */
export async function removeSenderBlock(env: AppBindings, orgId: string, id: string) {
  assertLiveService(env);
  const [removed] = await createDb(env.DB)
    .delete(mailSenderRule)
    .where(
      and(
        eq(mailSenderRule.id, id),
        eq(mailSenderRule.organizationId, orgId),
        eq(mailSenderRule.verdict, "block"),
      ),
    )
    .returning({ id: mailSenderRule.id });
  if (!removed) throw new HTTPException(404, { message: "Blocked sender not found." });
}
