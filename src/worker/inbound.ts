import { operatorRoleTarget, routingPublicDomain } from "./public-mail.ts";
import { convert } from "html-to-text";
import PostalMime from "postal-mime";
import { extractMailHeaders } from "./mail-headers.ts";
import { listUnsubscribeFromHeaders } from "../core/mail-unsubscribe.ts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { createDb, type Database } from "./db/client.ts";
import { mail, forwardDelivery } from "./db/schema/index.ts";
import { resolveMailRecipient } from "./mail-routing.ts";
import { readBounded } from "./read-bounded.ts";
import { MAX_EMAIL_BYTES } from "../core/contracts/attachments.ts";
import {
  inboundFileBatches,
  inboundFileName,
  inboundFileType,
  reserveFiles,
} from "./attachments.ts";
import { HTTPException } from "hono/http-exception";
import { cloudflareDmarc } from "./mail-spam-filter.ts";
import { enqueueMailJob, processInboundArrival } from "./mail-jobs.ts";
import type { AppBindings } from "./env.ts";
import { createLogger, errorSummary, type Logger } from "./observability/log.ts";
import { preserveIncomingOriginal, receiptAuthority } from "./inbound-originals.ts";
import { contentDigest } from "./mail-transfer.ts";
import { matchingForwardDestinations } from "./mail-forwarding.ts";
import { forwardEnqueueStatements } from "./forward-enqueue.ts";
import { processForwardDeliveries } from "./forward-delivery.ts";
import { verifiedForwardLoop } from "./forward-transport.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { inboundRefusal, inboundStoredBytes, type InboundRefusal } from "./storage-quota.ts";
import { extractionAdmissionStatements, extractionSource } from "./mail-extraction-jobs.ts";
import { autoReplyCandidate } from "./mail-auto-reply.ts";
import type { EmailSender } from "./email/index.ts";

// Email Routing limits total wire bytes with no separate attachment-count cap.
export const MAX_INBOUND_MESSAGE_BYTES = MAX_EMAIL_BYTES;

/** The SMTP rejection text the sender's server sees (ADR 0142, 0197). */
export const INBOUND_REFUSAL_REASONS: Record<InboundRefusal, string> = {
  sender_limit: "Too much mail from this sender today. Try again tomorrow.",
  workspace_limit: "This mailbox received too much mail today. Try again tomorrow.",
  full: "Mailbox is full.",
};

/** The production event adapter returns no application data to Email Routing.
 * The email trigger has no app error handler: a failed D1/Drizzle query carries
 * bound sender, subject and body values in its message, which Workers Logs and
 * Issues would record verbatim. Log only a content-free summary and rethrow a
 * generic error, so unstored mail stays a temporary failure (never setReject). */
export async function receiveEmail(
  message: ForwardableEmailMessage,
  env: AppBindings,
  ctx: Pick<ExecutionContext, "waitUntil">,
  log = createLogger({ env: env.APP_ENV, trigger: "email" }),
) {
  const started = Date.now();
  try {
    assertLiveService(env);
    const receipt = await receiveInbound(message, env, ctx, { log });
    log.info("mail.inbound", {
      outcome: receipt ? "retained" : "rejected",
      durationMs: Date.now() - started,
      ...(receipt
        ? {
            mailId: receipt.mailId,
            forwardDeliveryCount: receipt.deliveryIds.length,
            ...(receipt.operatorRole ? { route: "operator_role" } : {}),
          }
        : {}),
    });
  } catch (error) {
    const unavailable = error instanceof HTTPException && error.status === 503;
    log[unavailable ? "warn" : "error"]("mail.inbound_failed", {
      outcome: unavailable ? "unavailable" : "failed",
      durationMs: Date.now() - started,
      ...errorSummary(error),
    });
    throw unavailable
      ? new HTTPException(503, { message: "Incoming mail is temporarily unavailable." })
      : new Error("Incoming mail could not be stored. Retry delivery.");
  }
}

/** Used by the event adapter and the isolated, owned development rehearsal. */
export async function receiveInbound(
  message: ForwardableEmailMessage,
  env: AppBindings,
  ctx: Pick<ExecutionContext, "waitUntil">,
  options: {
    dispatchForwarding?: boolean;
    log?: Logger;
    /** Process arrival work in this invocation even when a queue is bound. */
    inline?: boolean;
    /** Sends an automatic reply in tests; hosted work uses the configured sender. */
    autoReplySender?: EmailSender;
  } = {},
) {
  // Fail the invocation before even consuming MIME. Returning normally would
  // acknowledge mail we did not retain; setReject would permanently reject it.
  assertLiveService(env);
  if (message.rawSize > MAX_INBOUND_MESSAGE_BYTES) {
    message.setReject("Message exceeds 25 MiB.");
    return null;
  }
  const db = createDb(env.DB),
    address = message.to.trim().toLowerCase();
  const publicDomain = routingPublicDomain(env);
  const route = await resolveInboundRoute(db, env, address, publicDomain);
  if (!route) {
    message.setReject("Unknown mailbox.");
    return null;
  }
  const { inbox, operatorRole } = route;
  // Released once the original is stored.
  let raw: Uint8Array | null;
  try {
    raw = await readBounded(message.raw, MAX_INBOUND_MESSAGE_BYTES, message.rawSize);
  } catch (error) {
    if (!(error instanceof HTTPException) || error.status !== 413) throw error;
    message.setReject("Message exceeds 25 MiB.");
    return null;
  }
  const parsed = await new PostalMime().parse(raw);
  const headers = extractMailHeaders(parsed);
  // Only the checked addresses are kept, never the raw header.
  const unsubscribe = listUnsubscribeFromHeaders(parsed.headers);
  // Email Routing prepends its own Authentication-Results header before invoking
  // the Worker; only that first header counts (ADR 0165). X-Spam-*, later
  // Authentication-Results and ARC copies are preserved source content only.
  const fields = {
    from: parsed.from?.address || message.from,
    to: address,
    subject: parsed.subject || "(No subject)",
    text:
      parsed.text ||
      (parsed.html
        ? convert(parsed.html, {
            wordwrap: false,
            selectors: [{ selector: "img", format: "skip" }],
          })
        : "This message has no body."),
  };
  // Only a parsed From address can be verified; the envelope fallback in `fields.from` cannot.
  const senderDmarc = cloudflareDmarc(parsed.headers, parsed.from?.address ?? "");
  // One digest of the exact bytes serves the receipt and the stored original.
  const receipt = { envelopeFrom: message.from, sha256: await contentDigest(raw) };
  const existing = await retainedReceipt(db, inbox, address, receipt, parsed.messageId, fields);
  if (existing) return { ...existing, operatorRole };
  // A full workspace bounces new mail to the sender rather than losing it (ADR 0142).
  // Admission charges everything this message will store, and one sender or one
  // busy day cannot take the whole quota (ADR 0197).
  const refusal = await inboundRefusal(
    env,
    inbox.organizationId,
    { from: fields.from, envelopeFrom: message.from },
    inboundStoredBytes(raw, fields.text.slice(0, 100000), parsed.attachments),
  );
  if (refusal) {
    (options.log ?? createLogger({ env: env.APP_ENV })).info("mail.inbound_refused", {
      reason: refusal,
      ...(operatorRole ? { route: "operator_role" } : {}),
    });
    message.setReject(INBOUND_REFUSAL_REASONS[refusal]);
    return null;
  }
  const id = crypto.randomUUID(),
    receivedAt = new Date().toISOString(),
    now = Date.now();
  // Files first, then the original: the parsed attachments move into
  // `reserveFiles`, which drops each one once its write starts, so they are
  // collectable before the original is sealed.
  const files = await reserveFiles(
    env,
    inbox.organizationId,
    parsed.attachments.splice(0).map((file, index) => ({
      filename: inboundFileName(file.filename, index),
      type: inboundFileType(file.mimeType),
      bytes:
        typeof file.content === "string"
          ? new TextEncoder().encode(file.content)
          : new Uint8Array(file.content),
      disposition: file.disposition === "inline" ? ("inline" as const) : ("attachment" as const),
      // oxlint-disable-next-line no-control-regex -- sanitize untrusted MIME control characters.
      contentId: file.contentId?.replace(/[\x00-\x1f\x7f]/g, "").slice(0, 998) ?? null,
    })),
  );
  const original = await preserveIncomingOriginal(
    env,
    inbox,
    id,
    raw,
    { from: message.from, to: address },
    receivedAt,
    receipt.sha256,
  );
  raw = null;
  // Operator role mail is hostile by design (abuse reports, backscatter): it is
  // read in senlo and never re-sent under our identity by a forwarding rule.
  const matches = operatorRole
    ? []
    : await matchingForwardDestinations(db, inbox.organizationId, inbox.id, fields);
  // Only a marker this installation signed for this workspace is a loop; a
  // sender-written X-Senlo-Forwarded must not switch off forwarding.
  const suppression = (await verifiedForwardLoop(
    env,
    inbox.organizationId,
    parsed.headers
      .filter((header) => header.key.toLowerCase() === "x-senlo-forwarded")
      .map((header) => header.value),
  ))
    ? "loop_detected"
    : parsed.headers.filter((header) => header.key.toLowerCase() === "received").length >= 50
      ? "hop_limit"
      : null;
  const extraction =
    !suppression && matches.some((match) => match.invoiceRuleIds.length)
      ? extractionSource({
          id,
          organizationId: inbox.organizationId,
          subject: fields.subject,
          text: fields.text.slice(0, 100000),
          receivedAt,
          contentTruncated: fields.text.length > 100000,
          receiptSha256: original.sha256,
          sourceSha256: original.sha256,
        })
      : null;
  const extractionAdmission =
    extraction?.state === "ready" ? extractionAdmissionStatements(env, extraction) : null;
  if (extractionAdmission)
    for (const match of matches)
      match.matchingRules = match.matchingRules.map((rule) =>
        match.invoiceRuleIds.includes(rule.id)
          ? { ...rule, extractionId: extractionAdmission.id }
          : rule,
      );
  const detailSource =
    !suppression && matches.some((match) => match.detailsRuleIds.length)
      ? extractionSource(
          {
            id,
            organizationId: inbox.organizationId,
            subject: fields.subject,
            text: fields.text.slice(0, 100000),
            receivedAt,
            contentTruncated: fields.text.length > 100000,
            receiptSha256: original.sha256,
            sourceSha256: original.sha256,
          },
          "details",
        )
      : null;
  const detailAdmission =
    detailSource?.state === "ready" ? extractionAdmissionStatements(env, detailSource) : null;
  if (detailAdmission)
    for (const match of matches)
      match.matchingRules = match.matchingRules.map((rule) =>
        match.detailsRuleIds.includes(rule.id)
          ? { ...rule, detailsExtractionId: detailAdmission.id }
          : rule,
      );
  const jobs = forwardEnqueueStatements(
    env,
    { id, organizationId: inbox.organizationId, mailboxId: inbox.id, envelopeFrom: inbox.address },
    matches,
    suppression,
    now,
  );
  // Operator role mail is never answered; the mailbox's own setting decides the rest (ADR 0232).
  const autoReply = operatorRole
    ? null
    : await autoReplyCandidate(env, {
        box: inbox,
        mailId: id,
        recipient: address,
        envelopeFrom: message.from,
        from: fields.from,
        senderDmarc,
        headers: parsed.headers,
        headersKnown: headers.headersKnown,
        headerTo: headers.headerTo,
        cc: headers.cc,
        now,
        log: options.log ?? createLogger({ env: env.APP_ENV }),
      });
  const authority = receiptAuthority(db, inbox, route.authorityAddress, publicDomain);
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO mail
      (id, organization_id, mailbox_id, sender, recipient, sender_name, subject, body, received_at, message_id, source, has_original, content_truncated, cc, bcc, header_to, reply_to, rfc_message_id, in_reply_to, "references", headers_known, envelope_to, envelope_from, receipt_sha256, sender_dmarc, list_unsubscribe)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'inbound', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (${authority.sql})
      AND EXISTS (SELECT 1 FROM mail_original o WHERE o.id = ? AND o.organization_id = ?
        AND o.candidate_mail_id = ? AND o.mailbox_id = ? AND o.sha256 = ? AND o.size = ?
        AND o.state = 'pending' AND o.ingestion = 'inbound')
      ON CONFLICT DO NOTHING`).bind(
      id,
      inbox.organizationId,
      inbox.id,
      fields.from,
      address,
      parsed.from?.name || "",
      fields.subject,
      fields.text.slice(0, 100000),
      receivedAt,
      parsed.messageId || null,
      fields.text.length > 100000 ? 1 : 0,
      headers.cc,
      headers.bcc,
      JSON.stringify(headers.headerTo),
      JSON.stringify(headers.replyTo),
      headers.rfcMessageId,
      JSON.stringify(headers.inReplyTo),
      JSON.stringify(headers.references),
      headers.headersKnown ? 1 : 0,
      address,
      receipt.envelopeFrom,
      original.sha256,
      senderDmarc,
      unsubscribe ? JSON.stringify(unsubscribe) : null,
      ...authority.params,
      original.id,
      inbox.organizationId,
      id,
      inbox.id,
      original.sha256,
      original.size,
    ),
    ...inboundFileBatches(files).map((batch) =>
      env.DB.prepare(`UPDATE mail_attachment SET mail_id = ?, state = 'ready'
        WHERE id IN (SELECT value FROM json_each(?)) AND organization_id = ? AND state = 'pending'
        AND EXISTS (SELECT 1 FROM mail WHERE id = ? AND organization_id = ?)`).bind(
        id,
        JSON.stringify(batch.map((file) => file.id)),
        inbox.organizationId,
        id,
        inbox.organizationId,
      ),
    ),
    env.DB.prepare(`UPDATE mail_original SET mail_id = ?, state = 'ready' WHERE id = ? AND organization_id = ? AND state = 'pending'
      AND EXISTS (SELECT 1 FROM mail WHERE id = ? AND organization_id = ?)`).bind(
      id,
      original.id,
      inbox.organizationId,
      id,
      inbox.organizationId,
    ),
    ...(extractionAdmission?.statements ?? []),
    ...(detailAdmission?.statements ?? []),
    ...jobs.map((job) => job.statement),
    ...(autoReply ? [autoReply] : []),
  ]);
  const [published] = await db
    .select({ id: mail.id })
    .from(mail)
    .where(and(eq(mail.id, id), eq(mail.organizationId, inbox.organizationId)))
    .limit(1);
  if (!published) {
    const current = (await resolveInboundRoute(db, env, address, publicDomain))?.inbox;
    if (!current || current.id !== inbox.id || current.organizationId !== inbox.organizationId) {
      message.setReject("Mailbox routing changed. Retry delivery.");
      return null;
    }
    // An exact concurrent delivery won; its original, files and queue remain
    // authoritative. Our private reservations are eligible for cleanup.
    const winner = await retainedReceipt(db, inbox, address, receipt, null, fields);
    if (winner) return { mailId: winner.mailId, deliveryIds: [], operatorRole };
    throw new Error("Incoming mail publication was not confirmed.");
  }
  const queued = await db
    .select({ id: forwardDelivery.id })
    .from(forwardDelivery)
    .where(
      and(eq(forwardDelivery.organizationId, inbox.organizationId), eq(forwardDelivery.mailId, id)),
    );
  const log = options.log ?? createLogger({ env: env.APP_ENV });
  const awaitingCategory = !suppression && matches.some((match) => match.awaitingCategory);
  const job = {
    kind: "inbound" as const,
    organizationId: inbox.organizationId,
    mailId: id,
    extractionIds: [extractionAdmission?.id, detailAdmission?.id].filter(
      (value): value is string => !!value,
    ),
    awaitingCategory,
  };
  // The queue message survives this invocation and retries with backoff
  // (ADR 0166). Without a queue, or when the send fails, the work runs here.
  if (options.inline || !(await enqueueMailJob(env, job, log)))
    ctx.waitUntil(
      processInboundArrival(env, job, log, {
        failOpen: true,
        dispatchForwarding: options.dispatchForwarding,
        autoReplySender: options.autoReplySender,
      }).catch(() => log.warn("mail.category_forwarding_failed", { messageId: id })),
    );
  if (queued.length && options.dispatchForwarding !== false)
    ctx.waitUntil(
      processForwardDeliveries(env, { limit: 5 }).catch(() =>
        log.warn("mail.forward_processing_failed", { messageId: id }),
      ),
    );
  return { mailId: id, deliveryIds: queued.map((job) => job.id), operatorRole };
}

/** Platform `abuse@`/`postmaster@`/`support@` belong to the operator, never to a
 * customer row (ADRs 0156, 0169): with no operator mailbox configured they are rejected. The
 * configured mailbox must exist exactly and keep its ordinary receiving
 * authority (an active domain claim off the platform domain); the stored
 * envelope recipient stays the role address. */
async function resolveInboundRoute(
  db: Database,
  env: AppBindings,
  address: string,
  publicDomain: string | undefined,
) {
  const target = operatorRoleTarget(env, address);
  if (target === undefined) {
    const inbox = await resolveMailRecipient(db, address, publicDomain);
    return inbox ? { inbox, authorityAddress: address, operatorRole: false } : null;
  }
  const inbox = target ? await resolveMailRecipient(db, target, publicDomain) : null;
  if (!inbox || inbox.address !== target) {
    if (target)
      createLogger({ env: env.APP_ENV }).warn("mail.operator_route_unavailable", {
        outcome: "rejected",
      });
    return null;
  }
  return { inbox, authorityAddress: target, operatorRole: true };
}

/** A delivery is the same receipt only when the transport envelope and exact
 * retained bytes match. Rows saved before receipt evidence existed match by
 * Message-ID only together with identical parsed content; different mail that
 * reuses an ID is always retained separately. */
async function retainedReceipt(
  db: Database,
  inbox: { id: string; organizationId: string },
  address: string,
  receipt: { envelopeFrom: string; sha256: string },
  messageId: string | null | undefined,
  fields: { from: string; subject: string; text: string },
) {
  const [exact] = await db
    .select({ id: mail.id })
    .from(mail)
    .where(
      and(
        eq(mail.organizationId, inbox.organizationId),
        eq(mail.mailboxId, inbox.id),
        eq(mail.envelopeTo, address),
        eq(mail.envelopeFrom, receipt.envelopeFrom),
        eq(mail.receiptSha256, receipt.sha256),
      ),
    )
    .limit(1);
  const [legacy] =
    exact || !messageId
      ? []
      : await db
          .select({ id: mail.id })
          .from(mail)
          .where(
            and(
              eq(mail.organizationId, inbox.organizationId),
              eq(mail.mailboxId, inbox.id),
              eq(mail.messageId, messageId),
              sql`${mail.source} != 'import'`,
              eq(mail.originFolder, "inbox"),
              eq(mail.isDemo, false),
              eq(mail.to, address),
              isNull(mail.receiptSha256),
              eq(mail.from, fields.from),
              eq(mail.subject, fields.subject),
              eq(mail.text, fields.text.slice(0, 100000)),
              eq(mail.contentTruncated, fields.text.length > 100000),
            ),
          )
          .limit(1);
  const match = exact ?? legacy;
  if (!match) return null;
  const jobs = await db
    .select({ id: forwardDelivery.id })
    .from(forwardDelivery)
    .where(
      and(
        eq(forwardDelivery.organizationId, inbox.organizationId),
        eq(forwardDelivery.mailId, match.id),
      ),
    );
  return { mailId: match.id, deliveryIds: jobs.map((job) => job.id) };
}
