/**
 * Automatic reply (vacation responder), ADR 0232.
 *
 * A person turns it on for a mailbox; it is their rule, not agent sending. On a
 * live arrival `autoReplyCandidate` decides from the message's own headers
 * whether a reply may be asked for at all (RFC 3834) and records one candidate
 * row per mailbox and sender in the batch that publishes the mail. Once the
 * arrival is categorised and known not to be spam, `sendAutoReply` claims the
 * candidate, saves the reply as an ordinary draft and sends it through
 * `sendOwnedDraft` as the member who saved the setting: the same sender
 * authority, sending budgets, suspension, sending stop and unknown-outcome
 * handling as a human send. A claimed row is never retried.
 *
 * The reply goes to exactly one address: the From address when it is a single
 * strict addr-spec, which is then the address Cloudflare verified. Every
 * candidate is settled: skipped when its arrival job fails for good, and
 * replaceable once stale. A saved reply draft keeps its automatic headers
 * while its marker exists and is removed with it if it was never sent.
 *
 * Imports, restores and replays never reach this path: only `receiveInbound`
 * creates candidates, and a restore switches every automatic reply off.
 */
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  AUTO_REPLY_DAILY_LIMIT,
  AUTO_REPLY_WINDOW_DAYS,
  autoReplyActive,
} from "../core/contracts/mailbox-settings.ts";
import { DAY_MS } from "../core/contracts/service-policy.ts";
import { createDb } from "./db/client.ts";
import { mail, mailAutoReply, mailbox, mailSendAttempt } from "./db/schema/index.ts";
import { createEmailSender, type EmailSender } from "./email/index.ts";
import type { AppBindings } from "./env.ts";
import { AUTO_REPLY_HEADERS, sendOwnedDraft } from "./mail-send.ts";
import { prepareDraftFields } from "./mail-service.ts";
import { errorSummary, type Logger } from "./observability/log.ts";
import { accountSuspended } from "./operator-restrictions.ts";
import { operatorRoleTarget } from "./public-mail.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { draftQuotaError, quotaCheckedDraftBody } from "./storage-quota.ts";

export { AUTO_REPLY_HEADERS };
export const AUTO_REPLY_WINDOW_MS = AUTO_REPLY_WINDOW_DAYS * DAY_MS;
/** A candidate still waiting after this long was lost by its job. */
export const AUTO_REPLY_PENDING_MS = 60 * 60 * 1000;

/**
 * The one address an automatic reply may go to, lower-cased, or null. Only a
 * single strict addr-spec counts: one `@` and no comma, semicolon, whitespace,
 * angle bracket, quote, parenthesis, backslash or control character. A From
 * such as `<victim@a.example,x@b.example>` parses as one "address" whose last
 * domain passes DMARC; it must never become two recipients.
 */
export function replyAddress(from: string): string | null {
  // oxlint-disable-next-line no-control-regex -- control characters are what is refused.
  const part = /^[^\s@,;<>"'()\\\u0000-\u001f\u007f]+$/;
  const at = from.indexOf("@");
  if (from.length > 320 || at < 1 || at !== from.lastIndexOf("@")) return null;
  return part.test(from.slice(0, at)) && part.test(from.slice(at + 1)) ? from.toLowerCase() : null;
}

/** The subject of the message answered, safe to repeat in a header. */
export function echoedSubject(subject: string) {
  const clean = subject
    // oxlint-disable-next-line no-control-regex -- control characters are what is removed.
    .replace(/[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return `Auto: ${clean || "your message"}`;
}

type Box = typeof mailbox.$inferSelect;
export type AutoReplySuppression =
  | "off"
  | "other_recipient"
  | "unverified_sender"
  | "no_reply_sender"
  | "own_address"
  | "automatic_message"
  | "bulk_message"
  | "list_message"
  | "sender_suppressed"
  | "not_addressed";

/** RFC 3834 section 2 and common practice: addresses nobody reads. */
const NO_REPLY_LOCAL =
  /^(?:mailer-daemon|postmaster|listserv|majordomo|owner-.+|.+-owner|.+-request|(?:.*[-_.+])?(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|bounces?)(?:[-_.+=].*)?)$/;
const local = (address: string) => address.slice(0, address.lastIndexOf("@"));

/**
 * Why this arrival gets no automatic reply, or null when one may be asked for.
 * Everything here comes from the message itself and the mailbox setting; spam,
 * the per-sender window and sending limits are decided later.
 */
export function autoReplySuppression(input: {
  box: Pick<
    Box,
    "address" | "autoReplyEnabled" | "autoReplyBody" | "autoReplyStartsAt" | "autoReplyEndsAt"
  >;
  /** Envelope recipient this copy was delivered to. */
  recipient: string;
  /** Envelope sender; empty for a bounce. */
  envelopeFrom: string;
  from: string;
  senderDmarc: string;
  headers: readonly { key: string; value: string }[];
  headersKnown: boolean;
  headerTo: readonly string[];
  cc: string;
  now: number;
}): AutoReplySuppression | null {
  const { box } = input;
  if (
    !autoReplyActive(
      {
        enabled: box.autoReplyEnabled,
        body: box.autoReplyBody,
        startsAt: box.autoReplyStartsAt,
        endsAt: box.autoReplyEndsAt,
      },
      input.now,
    )
  )
    return "off";
  const address = box.address.toLowerCase();
  // Catch-all and operator role mail arrive for another address.
  if (input.recipient.trim().toLowerCase() !== address) return "other_recipient";
  // Only a sender Cloudflare authenticated: a forged From gets no backscatter.
  // The check verified the domain after the last `@` of this same string, so a
  // strict single address is exactly the verified one.
  if (input.senderDmarc !== "pass") return "unverified_sender";
  const from = replyAddress(input.from);
  if (!from) return "unverified_sender";
  if (from === address) return "own_address";
  const envelope = input.envelopeFrom.trim().toLowerCase().replace(/^<|>$/g, "");
  if (!envelope || !envelope.includes("@")) return "no_reply_sender";
  if (NO_REPLY_LOCAL.test(local(envelope)) || NO_REPLY_LOCAL.test(local(from)))
    return "no_reply_sender";
  let listed = false;
  for (const header of input.headers) {
    const key = header.key.toLowerCase(),
      value = header.value
        .replace(/\([^()]*\)/g, " ")
        .trim()
        .toLowerCase();
    if (key === "auto-submitted" && value.split(";")[0]!.trim() !== "no")
      return "automatic_message";
    if (key === "x-autoreply" || key === "x-autorespond" || key === "x-autoresponder")
      return "automatic_message";
    if (key === "precedence" && /^(?:bulk|list|junk|auto_reply)\b/.test(value))
      return "bulk_message";
    if (key === "x-auto-response-suppress") return "sender_suppressed";
    if (key === "return-path" && value.replace(/\s/g, "") === "<>") return "no_reply_sender";
    if (key.startsWith("list-")) listed = true;
  }
  if (listed) return "list_message";
  // BCC and list copies name someone else; unreadable headers prove nothing.
  if (!input.headersKnown) return "not_addressed";
  const addressed = [...input.headerTo, ...input.cc.split(",")].some(
    (value) => value.trim().toLowerCase() === address,
  );
  return addressed ? null : "not_addressed";
}

/** Identifier-minimal marker: the sender is stored only as this keyed digest. */
export async function autoReplySenderKey(
  env: Pick<AppBindings, "BETTER_AUTH_SECRET">,
  mailboxId: string,
  sender: string,
) {
  const secret = env.BETTER_AUTH_SECRET ?? "";
  if (secret.length < 32) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`senlo-auto-reply-sender-v1\0${mailboxId}\0${sender}`),
  );
  return Array.from(new Uint8Array(mac), (value) => value.toString(16).padStart(2, "0")).join("");
}

/**
 * The statement that records this arrival as a reply candidate, for the batch
 * that publishes the mail. It inserts nothing unless the mail row was published,
 * the setting is still the one evaluated, the sender is not one of the
 * workspace's own addresses, and the sender has no reply inside the window
 * (a newer setting revision or an earlier skip starts over).
 */
export async function autoReplyCandidate(
  env: AppBindings,
  input: Parameters<typeof autoReplySuppression>[0] & {
    box: Box;
    mailId: string;
    log?: Logger;
  },
) {
  const suppressed = autoReplySuppression(input);
  if (suppressed) {
    // Identifier-only: why a turned-on reply stayed silent for this arrival.
    if (suppressed !== "off")
      input.log?.info("mail.auto_reply", {
        mailId: input.mailId,
        outcome: `skipped_${suppressed}`,
        dmarc: input.senderDmarc,
      });
    return null;
  }
  const sender = replyAddress(input.from);
  const digest = sender ? await autoReplySenderKey(env, input.box.id, sender) : null;
  if (!sender || !digest) return null;
  const { box } = input;
  return env.DB.prepare(
    `INSERT INTO mail_auto_reply (id, organization_id, mailbox_id, sender_key, mail_id, setting_revision, state, created_at)
     SELECT ?1, b.organization_id, b.id, ?2, ?3, b.auto_reply_revision, 'pending', ?4 FROM mailbox b
     WHERE b.id = ?5 AND b.organization_id = ?6 AND b.address = ?7
       AND b.auto_reply_enabled = 1 AND b.auto_reply_revision = ?8
       AND EXISTS (SELECT 1 FROM member a WHERE a.organization_id = b.organization_id AND a.user_id = b.auto_reply_by)
       AND EXISTS (SELECT 1 FROM mail m WHERE m.id = ?3 AND m.organization_id = ?6)
       AND NOT EXISTS (SELECT 1 FROM mailbox own WHERE own.organization_id = ?6 AND lower(own.address) = ?9)
     ON CONFLICT(mailbox_id, sender_key) DO UPDATE SET id = excluded.id, mail_id = excluded.mail_id,
       reply_mail_id = NULL, setting_revision = excluded.setting_revision, state = 'pending',
       reason = NULL, created_at = excluded.created_at
     WHERE mail_auto_reply.state = 'skipped' OR mail_auto_reply.created_at <= ?10
       OR (mail_auto_reply.state = 'pending' AND mail_auto_reply.created_at <= ?11)
       OR (mail_auto_reply.setting_revision != excluded.setting_revision
         AND mail_auto_reply.created_at <= ?12)`,
  ).bind(
    crypto.randomUUID(),
    digest,
    input.mailId,
    input.now,
    box.id,
    box.organizationId,
    box.address,
    box.autoReplyRevision,
    sender,
    input.now - AUTO_REPLY_WINDOW_MS,
    // A candidate its job lost no longer holds the sender's place.
    input.now - AUTO_REPLY_PENDING_MS,
    // A changed reply reaches a sender again a day after their last one at the
    // earliest, so each row is at most one reply in the daily count.
    input.now - DAY_MS,
  );
}

/** Settles the candidate of an arrival whose job will never reach a spam
 * verdict (failed open, or dead-lettered), so it does not hold the sender's
 * place for the whole window. */
export async function skipAutoReply(
  env: Pick<AppBindings, "DB">,
  organizationId: string,
  mailId: string,
  reason: "skipped_unsettled" | "skipped_dead_lettered",
  log?: Logger,
) {
  const result = await createDb(env.DB)
    .update(mailAutoReply)
    .set({ state: "skipped", reason })
    .where(
      and(
        eq(mailAutoReply.organizationId, organizationId),
        eq(mailAutoReply.mailId, mailId),
        eq(mailAutoReply.state, "pending"),
      ),
    );
  if (result.meta.changes) log?.info("mail.auto_reply", { mailId, outcome: reason });
  return result.meta.changes > 0;
}

export type AutoReplyOutcome =
  | "none"
  | "sent"
  | "uncertain"
  | "skipped_spam"
  | "skipped_changed"
  | "skipped_sender_left"
  | "skipped_suspended"
  | "skipped_daily_limit"
  | "skipped_storage"
  | "skipped_refused"
  | "skipped_failed"
  | "claimed_elsewhere"
  | "failed";

/**
 * Sends the automatic reply an arrival asked for, once its spam verdict is
 * settled. Idempotent: the candidate is claimed by one conditional update, and
 * a claimed row is never sent again, whatever happened to the first attempt.
 */
export async function sendAutoReply(
  env: AppBindings,
  organizationId: string,
  mailId: string,
  options: { log?: Logger; now?: number; sender?: EmailSender; spam?: boolean } = {},
): Promise<AutoReplyOutcome> {
  assertLiveService(env);
  const db = createDb(env.DB),
    now = options.now ?? Date.now();
  const [candidate] = await db
    .select()
    .from(mailAutoReply)
    .where(
      and(
        eq(mailAutoReply.organizationId, organizationId),
        eq(mailAutoReply.mailId, mailId),
        eq(mailAutoReply.state, "pending"),
      ),
    )
    .limit(1);
  if (!candidate) return "none";
  const done = (outcome: AutoReplyOutcome, fields: Record<string, unknown> = {}) => {
    options.log?.info("mail.auto_reply", { mailId, outcome, ...fields });
    return outcome;
  };
  const skip = async (outcome: AutoReplyOutcome, fields?: Record<string, unknown>) => {
    await db
      .update(mailAutoReply)
      .set({ state: "skipped", reason: outcome })
      .where(and(eq(mailAutoReply.id, candidate.id), eq(mailAutoReply.state, "pending")));
    return done(outcome, fields);
  };
  const [[incoming], [box]] = await db.batch([
    db
      .select()
      .from(mail)
      .where(and(eq(mail.id, mailId), eq(mail.organizationId, organizationId)))
      .limit(1),
    db
      .select()
      .from(mailbox)
      .where(and(eq(mailbox.id, candidate.mailboxId), eq(mailbox.organizationId, organizationId)))
      .limit(1),
  ]);
  if (!incoming || !box) return skip("skipped_changed");
  if (
    options.spam ||
    incoming.spamVerdict === "spam" ||
    incoming.folder === "spam" ||
    incoming.folder === "trash"
  )
    return skip("skipped_spam");
  let operatorRole = true;
  try {
    operatorRole = operatorRoleTarget(env, incoming.to) !== undefined;
  } catch {
    // An unreadable operator configuration answers nothing.
  }
  const recipient = replyAddress(incoming.from);
  if (
    operatorRole ||
    !recipient ||
    incoming.source !== "inbound" ||
    incoming.senderDmarc !== "pass" ||
    incoming.to !== box.address ||
    box.autoReplyRevision !== candidate.settingRevision ||
    !autoReplyActive(
      {
        enabled: box.autoReplyEnabled,
        body: box.autoReplyBody,
        startsAt: box.autoReplyStartsAt,
        endsAt: box.autoReplyEndsAt,
      },
      now,
    )
  )
    return skip("skipped_changed");
  // The member who saved the setting sends; someone who left sends nothing.
  const actor = box.autoReplyBy
    ? await env.DB.prepare(
        `SELECT u.id, u.email_verified AS verified FROM user u
         JOIN member a ON a.user_id = u.id AND a.organization_id = ?2 WHERE u.id = ?1`,
      )
        .bind(box.autoReplyBy, organizationId)
        .first<{ id: string; verified: number }>()
    : null;
  if (!actor) return skip("skipped_sender_left");
  // A suspended account has no session to send with; its rule sends nothing either (ADR 0154).
  if (await accountSuspended(env.DB, actor.id)) return skip("skipped_suspended");

  // The claim and the workspace's daily cap are one statement: concurrent
  // arrivals cannot both take the last place (ADR 0232).
  const [claimed] = await db
    .update(mailAutoReply)
    .set({ state: "replying" })
    .where(
      and(
        eq(mailAutoReply.id, candidate.id),
        eq(mailAutoReply.state, "pending"),
        sql`(SELECT count(*) FROM mail_auto_reply r WHERE r.organization_id = ${organizationId}
          AND r.state IN ('replying','sent') AND r.created_at >= ${now - DAY_MS}) < ${AUTO_REPLY_DAILY_LIMIT}`,
      ),
    )
    .returning({ id: mailAutoReply.id });
  if (!claimed) {
    const [still] = await db
      .select({ state: mailAutoReply.state })
      .from(mailAutoReply)
      .where(eq(mailAutoReply.id, candidate.id))
      .limit(1);
    return still?.state === "pending" ? skip("skipped_daily_limit") : done("claimed_elsewhere");
  }
  // From here nothing is retried: a row left `replying` holds the sender's window.
  const replyId = crypto.randomUUID();
  const settle = (state: "replying" | "sent" | "skipped", reason: AutoReplyOutcome) =>
    db
      .update(mailAutoReply)
      .set({ state, reason })
      .where(and(eq(mailAutoReply.id, candidate.id), eq(mailAutoReply.state, "replying")));
  /** Removes the reply draft when nothing was ever sent from it. */
  const discard = async () =>
    (
      await db
        .delete(mail)
        .where(
          and(
            eq(mail.id, replyId),
            eq(mail.organizationId, organizationId),
            eq(mail.folder, "drafts"),
            eq(mail.deliveryState, "idle"),
            sql`NOT EXISTS (SELECT 1 FROM ${mailSendAttempt} a WHERE a.mail_id = ${mail.id})`,
          ),
        )
    ).meta.changes > 0;
  try {
    const subject = box.autoReplySubject || echoedSubject(incoming.subject);
    const { fields } = await prepareDraftFields(
      db,
      organizationId,
      {
        mailboxId: box.id,
        to: recipient,
        cc: "",
        bcc: "",
        subject,
        text: box.autoReplyBody,
        replyToId: incoming.id,
      },
      env,
    );
    try {
      // The draft and its link to the marker commit together: from its first
      // moment the draft is known as an automatic reply, so any send of it
      // carries the automatic headers and the sweep can remove it.
      await db.batch([
        db.insert(mail).values({
          ...fields,
          // One recipient, as given: never the result of parsing a list.
          to: recipient,
          cc: "",
          bcc: "",
          headerTo: [recipient],
          text: quotaCheckedDraftBody(organizationId, box.autoReplyBody),
          id: replyId,
          organizationId,
          senderName: box.name,
          folder: "drafts",
          originFolder: "drafts",
          unread: false,
          receivedAt: new Date(now).toISOString(),
        }),
        db
          .update(mailAutoReply)
          .set({ replyMailId: replyId })
          .where(and(eq(mailAutoReply.id, candidate.id), eq(mailAutoReply.state, "replying"))),
      ]);
    } catch (error) {
      if (!draftQuotaError(error)) throw error;
      await settle("skipped", "skipped_storage");
      return done("skipped_storage");
    }
    const receipt = await sendOwnedDraft(
      env,
      db,
      organizationId,
      replyId,
      { id: actor.id, emailVerified: actor.verified === 1 },
      options.sender ?? createEmailSender(env),
      // The candidate id is the send intent: one candidate, one send attempt.
      { intentId: candidate.id, revision: 0 },
      { now, onlyRecipient: recipient },
    );
    const accepted = receipt.attempt.state === "accepted";
    await settle("sent", accepted ? "sent" : "uncertain");
    return done(accepted ? "sent" : "uncertain", { sendAttemptState: receipt.attempt.state });
  } catch (error) {
    // Nothing reached the provider while the draft is idle with no send attempt:
    // it is removed, so no sendable automatic reply stays in Drafts, and the
    // sender may be answered at their next message. Once a send was claimed the
    // draft waits for a person in send recovery and the row keeps the window.
    const refused = error instanceof HTTPException && error.status < 500;
    const removed = await discard().catch(() => false);
    if (refused || removed) {
      const outcome = refused ? "skipped_refused" : "skipped_failed";
      await settle("skipped", outcome).catch(() => undefined);
      if (!refused) options.log?.warn("mail.auto_reply_failed", { mailId, ...errorSummary(error) });
      return done(outcome, refused ? { status: (error as HTTPException).status } : {});
    }
    await settle("replying", "failed").catch(() => undefined);
    options.log?.warn("mail.auto_reply_failed", { mailId, ...errorSummary(error) });
    return "failed";
  }
}

/**
 * Nightly housekeeping. Candidates a job lost are skipped; settings whose saving
 * member is gone are switched off and a departed person's signature is cleared
 * (the removal batch does both; this is the backstop for a leave whose follow-up
 * failed); markers past their window go, together with a reply draft that was
 * never sent, so no automatic reply stays sendable without its headers.
 */
export async function sweepAutoReplies(env: Pick<AppBindings, "DB">, now = Date.now()) {
  const db = createDb(env.DB);
  const expired = lte(mailAutoReply.createdAt, now - AUTO_REPLY_WINDOW_MS);
  const [, , , drafts, markers] = await db.batch([
    db
      .update(mailAutoReply)
      .set({ state: "skipped", reason: "skipped_expired" })
      .where(
        and(
          eq(mailAutoReply.state, "pending"),
          lte(mailAutoReply.createdAt, now - AUTO_REPLY_PENDING_MS),
        ),
      ),
    db
      .update(mailbox)
      .set({
        autoReplyEnabled: false,
        autoReplyBy: null,
        autoReplyRevision: sql`${mailbox.autoReplyRevision} + 1`,
      })
      .where(
        and(
          eq(mailbox.autoReplyEnabled, true),
          sql`NOT EXISTS (SELECT 1 FROM member a WHERE a.organization_id = ${mailbox.organizationId} AND a.user_id = ${mailbox.autoReplyBy})`,
        ),
      ),
    db
      .update(mailbox)
      .set({ signature: "", signatureLogoUrl: null })
      .where(
        and(
          sql`(${mailbox.signature} != '' OR ${mailbox.signatureLogoUrl} IS NOT NULL)`,
          sql`${mailbox.userId} IS NOT NULL`,
          sql`NOT EXISTS (SELECT 1 FROM member a WHERE a.organization_id = ${mailbox.organizationId} AND a.user_id = ${mailbox.userId})`,
        ),
      ),
    db
      .delete(mail)
      .where(
        and(
          eq(mail.folder, "drafts"),
          eq(mail.deliveryState, "idle"),
          inArray(
            mail.id,
            db.select({ id: mailAutoReply.replyMailId }).from(mailAutoReply).where(expired),
          ),
        ),
      )
      // Rows, not `changes`: deleting mail also runs its search-index triggers.
      .returning({ id: mail.id }),
    db.delete(mailAutoReply).where(expired).returning({ id: mailAutoReply.id }),
  ]);
  return { markers: markers.length, drafts: drafts.length };
}
