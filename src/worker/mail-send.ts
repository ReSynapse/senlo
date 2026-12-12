import { PUBLIC_MAIL_LIMITS } from "../core/contracts/onboarding.ts";
import { publicMailDomain, routingPublicDomain } from "./public-mail.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { grantedAddress } from "./address-grant-authority.ts";
import { HTTPException } from "hono/http-exception";
import { sendableDraftInput } from "../core/contracts/mail.ts";
import {
  buildReplyThread,
  outboundThreadHeaders,
  parseMailRecipients,
  parseRfcMessageIds,
} from "../core/mail-recipients.ts";
import { prepareSendAttachments } from "./attachments.ts";
import type { Database } from "./db/client.ts";
import { mail, mailAutoReply, mailSendAttempt, publicSendUsage } from "./db/schema/index.ts";
import type { EmailSender } from "./email/index.ts";
import type { AppBindings } from "./env.ts";
import { hydrateMailHeaders } from "./mail-headers.ts";
import { outgoingHtml } from "./mail-outgoing-html.ts";
import { ownedMail } from "./mail-service.ts";
import { SENDING_STOPPED, sendingStopped } from "./operator-restrictions.ts";
import {
  actorAuthority,
  acceptSendAttempt,
  findSendAttempt,
  sendConflict,
  sendReceipt,
  sendSnapshot,
  refuseSendAttempt,
  unknownSendAttempt,
} from "./mail-send-attempts.ts";

type Message = typeof mail.$inferSelect;
/** Headers every automatic reply carries so other responders stay quiet (ADR 0232). */
export const AUTO_REPLY_HEADERS = Object.freeze({
  "Auto-Submitted": "auto-replied",
  "X-Auto-Response-Suppress": "All",
});
const stopped = () => new HTTPException(403, { message: SENDING_STOPPED });
/** Operator sending stop for the workspace, evaluated inside each claim (ADR 0154). */
const sendingAllowed = (organizationId: string) =>
  sql`NOT EXISTS (SELECT 1 FROM operator_restriction r WHERE r.kind = 'sending_stop' AND r.subject_id = ${organizationId} AND r.lifted_at IS NULL)`;
const changed = () =>
  new HTTPException(409, {
    message: "Draft, reply source or sender authority changed. Refresh before sending.",
  });

/** Evaluated in the final claim, after file/header preparation. A previously
 * verified domain does not authorize sending after its ownership is revoked. */
export function senderAuthority(
  env: AppBindings,
  row: Pick<Message, "mailboxId" | "organizationId" | "from">,
) {
  const preview = env.APP_ENV === "development" ? 1 : 0;
  const publicDomain = routingPublicDomain(env) ?? "";
  return sql`EXISTS (SELECT 1 FROM mailbox b
    WHERE b.id = ${row.mailboxId} AND b.organization_id = ${row.organizationId} AND b.address = ${row.from}
      AND (${preview} = 1 OR substr(b.address, instr(b.address, '@') + 1) = ${publicDomain}
        OR EXISTS (SELECT 1 FROM mail_domain d JOIN domain_claim c ON c.domain_id = d.id AND c.name = d.name
          WHERE d.organization_id = b.organization_id AND d.name = substr(b.address, instr(b.address, '@') + 1) AND d.state = 'active')
        OR ${grantedAddress(sql`b.id`, sql`b.address`, sql`substr(b.address, instr(b.address, '@') + 1)`)}))`;
}

/** Public sending limits follow the sending account, not only the workspace
 * (ADR 0198). With a platform domain configured, every send is limited when the
 * workspace has a platform mailbox (as before) and otherwise unless the sender
 * is the configured operator or the workspace is owned by the operator. So a
 * public account's custom-domain workspace cannot skip the per-account budget. */
export async function publicSendingLimited(
  env: AppBindings,
  organizationId: string,
  actorId: string,
): Promise<boolean> {
  const platform = publicMailDomain(env);
  if (!platform) return false;
  const operator = env.WORKSPACE_OWNER_EMAIL?.trim().toLowerCase() || null;
  const row = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM mailbox b WHERE b.organization_id = ?1
         AND substr(b.address, instr(b.address, '@') + 1) = ?2) AS platform_box,
       (?3 IS NOT NULL AND (
         EXISTS (SELECT 1 FROM user u WHERE u.id = ?4 AND u.email_verified = 1 AND lower(u.email) = ?3)
         OR EXISTS (SELECT 1 FROM member m JOIN user u ON u.id = m.user_id
           WHERE m.organization_id = ?1 AND (',' || replace(m.role, ' ', '') || ',') LIKE '%,owner,%'
             AND u.email_verified = 1 AND lower(u.email) = ?3))) AS operator`,
  )
    .bind(organizationId, platform, operator, actorId)
    .first<{ platform_box: number; operator: number }>();
  return Boolean(row?.platform_box) || !row?.operator;
}

export async function sendOwnedDraft(
  env: AppBindings,
  db: Database,
  organizationId: string,
  id: string,
  actor: { id: string; emailVerified: boolean },
  capture: EmailSender,
  input: { intentId: string; revision: number },
  options: {
    now?: number;
    timeoutMs?: number;
    waitUntil?: (task: Promise<unknown>) => void;
    /** Claims a held send (ADR 0218): the draft must still be `scheduled` under this intent. */
    held?: boolean;
    /** An automatic reply goes to exactly this one address (ADR 0232): any other
     * recipient list refuses the send before anything is claimed. */
    onlyRecipient?: string;
  } = {},
) {
  assertLiveService(env);
  const { intentId, revision } = input;
  const from = options.held ? "scheduled" : "idle";
  let current = await ownedMail(db, organizationId, id);
  const previous = await findSendAttempt(db, organizationId, intentId);
  if (previous) {
    if (previous.mailId !== id) throw sendConflict();
    return { ...(await sendReceipt(db, organizationId, intentId)), message: current };
  }
  if (
    current.folder !== "drafts" ||
    current.deliveryState !== from ||
    current.sendRevision !== revision ||
    (options.held && current.scheduledSendIntent !== intentId)
  )
    throw sendConflict();
  if (await sendingStopped(env.DB, organizationId)) throw stopped();
  if (env.APP_ENV !== "development" && !env.EMAIL)
    throw new HTTPException(503, { message: "Cloudflare Email Service is not configured." });
  if (env.APP_ENV !== "development" && !actor.emailVerified)
    throw new HTTPException(403, { message: "Verify your account email before sending." });
  current = await hydrateMailHeaders(env, current, { required: true });
  if (current.sendRevision !== revision) throw sendConflict();
  if (!sendableDraftInput.safeParse(current).success)
    throw new HTTPException(422, {
      message:
        "Add valid recipients, a subject and a message before sending (at most 50 recipients).",
    });
  const recipients = parseMailRecipients(current, { requireTo: false });
  if (
    options.onlyRecipient !== undefined &&
    (recipients.to.length !== 1 ||
      recipients.to[0] !== options.onlyRecipient ||
      recipients.cc.length ||
      recipients.bcc.length)
  )
    throw new HTTPException(422, { message: "An automatic reply has exactly one recipient." });
  // A draft an automatic reply saved keeps its headers whoever sends it later,
  // for as long as its marker row exists.
  const [automatic] = await db
    .select({ id: mailAutoReply.id })
    .from(mailAutoReply)
    .where(and(eq(mailAutoReply.replyMailId, id), eq(mailAutoReply.organizationId, organizationId)))
    .limit(1);
  const html = automatic ? undefined : outgoingHtml(current.text, current.signatureLogoUrl);
  const limited = await publicSendingLimited(env, organizationId, actor.id);
  if (
    limited &&
    recipients.to.length + recipients.cc.length + recipients.bcc.length >
      PUBLIC_MAIL_LIMITS.recipientsPerMessage
  )
    throw new HTTPException(422, {
      message: "Public accounts can send to at most 10 recipients per message.",
    });
  if (limited && !actor.emailVerified)
    throw new HTTPException(403, { message: "Verify your recovery email before sending." });
  if (current.replyTo.length > 1)
    throw new HTTPException(422, {
      message:
        "The sending provider supports one Reply-To address. Preserve this original and prepare a draft with one reply destination before sending.",
    });
  const parent = current.replyToId
    ? await hydrateMailHeaders(env, await ownedMail(db, organizationId, current.replyToId), {
        required: true,
      })
    : null;
  const thread = parent ? buildReplyThread(parent) : outboundThreadHeaders(current);
  const preparedFiles = await prepareSendAttachments(env, organizationId, id);
  const attachments = preparedFiles.map(({ sha256: _sha256, ...file }) => file);
  const canonical = {
    ...current,
    to: recipients.to.join(", "),
    cc: recipients.cc.join(", "),
    bcc: recipients.bcc.join(", "),
  };
  const snapshot = await sendSnapshot(canonical, {
    from: current.from,
    recipients,
    subject: current.subject,
    text: current.text,
    ...(html ? { html } : {}),
    replyTo: current.replyTo,
    thread,
    attachments: preparedFiles.map(({ content, ...file }) => ({
      ...file,
      size: content.byteLength,
    })),
  });
  const token = crypto.randomUUID(),
    now = options.now ?? Date.now(),
    windowStart = now - 24 * 60 * 60 * 1000;
  const claim = db
    .update(mail)
    .set({
      deliveryState: "sending",
      activeSendAttemptId: intentId,
      sendRevision: sql`${mail.sendRevision} + 1`,
      headerTo: recipients.to,
      cc: canonical.cc,
      bcc: canonical.bcc,
      inReplyTo: thread.inReplyTo,
      references: thread.references,
      rfcMessageId: null,
      providerMessageId: null,
      headersKnown: true,
      envelopeTo: null,
      scheduledSendIntent: null,
      scheduledSendError: null,
    })
    .where(
      and(
        eq(mail.id, id),
        eq(mail.sendRevision, revision),
        actorAuthority(organizationId, actor.id, { verified: env.APP_ENV !== "development" }),
        sql`NOT EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.id = ${intentId})`,
        sql`NOT EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.organization_id = ${organizationId} AND a.mail_id = ${id} AND a.state = 'conflict')`,
        eq(mail.organizationId, organizationId),
        eq(mail.deliveryState, from),
        options.held ? eq(mail.scheduledSendIntent, intentId) : undefined,
        eq(mail.folder, "drafts"),
        eq(mail.mailboxId, current.mailboxId),
        eq(mail.from, current.from),
        eq(mail.to, current.to),
        eq(mail.cc, current.cc),
        eq(mail.bcc, current.bcc),
        eq(mail.subject, current.subject),
        eq(mail.text, current.text),
        current.replyToId === null ? isNull(mail.replyToId) : eq(mail.replyToId, current.replyToId),
        eq(mail.headerTo, current.headerTo),
        eq(mail.replyTo, current.replyTo),
        eq(mail.inReplyTo, current.inReplyTo),
        eq(mail.references, current.references),
        current.rfcMessageId === null
          ? isNull(mail.rfcMessageId)
          : eq(mail.rfcMessageId, current.rfcMessageId),
        eq(mail.attachmentRevision, current.attachmentRevision),
        senderAuthority(env, current),
        sendingAllowed(organizationId),
        // The workspace journal bounds shared workspaces; the account ledger survives
        // workspace deletion, so new workspaces never multiply one account's budget.
        limited
          ? sql`(SELECT count(*) FROM mail_send_attempt quota WHERE quota.organization_id = ${organizationId} AND quota.origin = 'live' AND quota.created_at >= ${windowStart}) < ${PUBLIC_MAIL_LIMITS.dailyMessages}
              AND (SELECT count(*) FROM public_send_usage spent WHERE spent.user_id = ${actor.id} AND spent.created_at >= ${windowStart}) < ${PUBLIC_MAIL_LIMITS.dailyMessages}`
          : undefined,
        parent
          ? sql`EXISTS (SELECT 1 FROM mail p WHERE p.id = ${parent.id} AND p.organization_id = ${organizationId}
              AND p.rfc_message_id IS ${parent.rfcMessageId} AND p.in_reply_to = ${JSON.stringify(parent.inReplyTo)}
              AND p."references" = ${JSON.stringify(parent.references)} AND p.message_id IS ${parent.messageId}
              AND p.source = ${parent.source} AND p.origin_folder = ${parent.originFolder} AND p.is_demo = ${parent.isDemo ? 1 : 0})`
          : undefined,
      ),
    )
    .toSQL();
  try {
    await env.DB.batch([
      env.DB.prepare(claim.sql).bind(...claim.params),
      env.DB.prepare(`INSERT INTO mail_send_attempt
        (id,organization_id,mail_id,mailbox_id,origin,state,attempt_token,lease_until,created_at,started_at,updated_at,initiated_by,snapshot)
        SELECT ?,?,?,?,'live','sending',?,?,?,?,?,?,? FROM mail m
        WHERE m.id = ? AND m.organization_id = ? AND m.active_send_attempt_id = ? AND m.send_revision = ? AND m.delivery_state = 'sending'
        ON CONFLICT(id) DO NOTHING`).bind(
        intentId,
        organizationId,
        id,
        current.mailboxId,
        token,
        now + 5 * 60 * 1000,
        now,
        now,
        now,
        actor.id,
        JSON.stringify(snapshot),
        id,
        organizationId,
        intentId,
        revision + 1,
      ),
      ...(limited
        ? [
            env.DB.prepare(`INSERT INTO public_send_usage (attempt_id,user_id,created_at)
              SELECT a.id,?,a.created_at FROM mail_send_attempt a WHERE a.id = ? AND a.attempt_token = ?
              ON CONFLICT(attempt_id) DO NOTHING`).bind(actor.id, intentId, token),
          ]
        : []),
    ]);
  } catch {
    // A lost claim receipt is not permission to dispatch. Lease recovery makes
    // even a committed-but-never-dispatched claim explicitly reviewable.
    const saved = await findSendAttempt(db, organizationId, intentId);
    if (saved?.mailId === id)
      return {
        ...(await sendReceipt(db, organizationId, intentId)),
        message: await ownedMail(db, organizationId, id),
      };
    throw new HTTPException(503, {
      message: "The send claim could not be confirmed. Refresh its receipt before retrying.",
    });
  }
  const attempt = await findSendAttempt(db, organizationId, intentId);
  if (!attempt || attempt.mailId !== id) {
    if (await sendingStopped(env.DB, organizationId)) throw stopped();
    if (limited) {
      const [usage] = await db
        .select({ count: sql<number>`count(*)` })
        .from(mailSendAttempt)
        .where(
          sql`organization_id = ${organizationId} AND origin = 'live' AND created_at >= ${windowStart}`,
        );
      if ((usage?.count ?? 0) >= PUBLIC_MAIL_LIMITS.dailyMessages)
        throw new HTTPException(429, {
          message:
            "This workspace reached its limit of 50 messages per 24 hours. Try again after earlier sends leave the window.",
        });
      const [own] = await db
        .select({ count: sql<number>`count(*)` })
        .from(publicSendUsage)
        .where(
          and(
            eq(publicSendUsage.userId, actor.id),
            sql`${publicSendUsage.createdAt} >= ${windowStart}`,
          ),
        );
      if ((own?.count ?? 0) >= PUBLIC_MAIL_LIMITS.dailyMessages)
        throw new HTTPException(429, {
          message:
            "Your account reached its limit of 50 messages per 24 hours across workspaces. Try again after earlier sends leave the window.",
        });
    }
    throw changed();
  }
  if (attempt.attemptToken !== token)
    return {
      ...(await sendReceipt(db, organizationId, intentId)),
      message: await ownedMail(db, organizationId, id),
    };
  const [dispatch] = await db
    .update(mailSendAttempt)
    .set({ revision: sql`${mailSendAttempt.revision} + 1` })
    .where(
      and(
        eq(mailSendAttempt.id, intentId),
        eq(mailSendAttempt.organizationId, organizationId),
        eq(mailSendAttempt.attemptToken, token),
        eq(mailSendAttempt.state, "sending"),
        sql`${mailSendAttempt.leaseUntil} > ${Date.now()}`,
        actorAuthority(organizationId, actor.id, { verified: env.APP_ENV !== "development" }),
        senderAuthority(env, current),
        sendingAllowed(organizationId),
        sql`EXISTS (SELECT 1 FROM mail m WHERE m.id = ${id} AND m.organization_id = ${organizationId} AND m.active_send_attempt_id = ${intentId} AND m.delivery_state = 'sending')`,
      ),
    )
    .returning();
  if (!dispatch) {
    // Nothing reached the provider. A stop is provably refused; other changes stay reviewable.
    if (await refuseSendAttempt(env, attempt, token, "sending_stopped")) throw stopped();
    await unknownSendAttempt(env, attempt, token, "authority_changed_before_dispatch");
    return {
      ...(await sendReceipt(db, organizationId, intentId)),
      message: await ownedMail(db, organizationId, id),
    };
  }
  const headers: Record<string, string> = automatic ? { ...AUTO_REPLY_HEADERS } : {};
  if (thread.inReplyTo.length) headers["In-Reply-To"] = thread.inReplyTo.join(" ");
  if (thread.references.length) headers.References = thread.references.join(" ");
  const completion = (async () => {
    let providerId: string | null = null,
      rfcId: string | null = null;
    try {
      if (env.APP_ENV === "development") {
        await capture.send({
          from: current.from,
          to: recipients.to[0] ?? "",
          toRecipients: recipients.to,
          cc: recipients.cc,
          bcc: recipients.bcc,
          headers,
          replyTo: current.replyTo[0],
          subject: current.subject,
          text: current.text,
          html: html ?? "",
          template: "user-message",
          attachments,
        });
      } else {
        const receipt = await env.EMAIL!.send({
          from: current.from,
          to: recipients.to,
          cc: recipients.cc,
          bcc: recipients.bcc,
          headers,
          replyTo: current.replyTo[0],
          subject: current.subject,
          text: current.text,
          ...(html ? { html } : {}),
          attachments,
        });
        if (
          !receipt ||
          typeof receipt.messageId !== "string" ||
          !receipt.messageId ||
          receipt.messageId.length > 998 ||
          /[\r\n]/.test(receipt.messageId)
        )
          throw new Error("Missing acceptance receipt.");
        providerId = receipt.messageId;
        const ids = parseRfcMessageIds(providerId);
        if (ids.length === 1 && ids[0] === providerId) rfcId = ids[0]!;
      }
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error ? error.code : null;
      if (
        env.APP_ENV !== "development" &&
        (code === "E_CONTENT_TOO_LARGE" || code === "E_TOO_MANY_ATTACHMENTS")
      ) {
        await refuseSendAttempt(env, attempt, token, "provider_attachment_limit", options.held);
        return;
      }
      await unknownSendAttempt(env, attempt, token, "provider_unknown");
      return;
    }
    // A lost settlement receipt must never overwrite committed acceptance.
    try {
      await acceptSendAttempt(env, attempt, token, providerId, rfcId);
    } catch {
      const saved = await findSendAttempt(db, organizationId, intentId);
      if (saved?.acceptanceSource === "provider" && saved.providerMessageId === providerId) return;
      // Retry only the positive receipt write, never the provider request.
      await acceptSendAttempt(env, attempt, token, providerId, rfcId);
    }
  })();
  options.waitUntil?.(completion.catch(() => undefined));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      completion,
      new Promise<void>((resolve, reject) => {
        timer = setTimeout(
          () => {
            void unknownSendAttempt(env, attempt, token, "provider_timeout").then(
              () => resolve(),
              reject,
            );
          },
          Math.max(1, Math.min(options.timeoutMs ?? 30000, 30000)),
        );
      }),
    ]);
  } catch {
    await unknownSendAttempt(env, attempt, token, "receipt_storage_unavailable");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return {
    ...(await sendReceipt(db, organizationId, intentId)),
    message: await ownedMail(db, organizationId, id),
  };
}
