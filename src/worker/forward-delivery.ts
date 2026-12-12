import { routingPublicDomain } from "./public-mail.ts";
import { outboundDeadline, outboundFailureFields } from "./outbound.ts";
import type { Logger } from "./observability/log.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { and, asc, eq, inArray, lte, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { canRetryForwardDelivery, canReviewForwardDelivery } from "../core/mail-forwarding.ts";
import { createDb, type Database } from "./db/client.ts";
import { forwardDelivery } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { currentForwardDeliveryAuthority } from "./mail-forwarding.ts";
import { prepareForwardDeliveryAuthority } from "./forward-authority.ts";
import { ownedOriginal, originalBytes } from "./mail-transfer.ts";
import { fileBucket } from "./attachments.ts";
import { resolveMailRecipient } from "./mail-routing.ts";
import { sendingStopped } from "./operator-restrictions.ts";
import {
  createForwardTransport,
  forwardWireBytes,
  ForwardRefusal,
  MAX_FORWARD_BYTES,
  verifiedForwardLoop,
  type ForwardTransport,
} from "./forward-transport.ts";

type Delivery = typeof forwardDelivery.$inferSelect;
const LEASE_MS = 5 * 60 * 1000;
/** A sending stop holds forwarded copies; they wait instead of being cancelled (ADR 0154). */
const STOPPED_RECHECK_MS = 60 * 60 * 1000;
const MAX_SEND_ATTEMPTS = 5;
const conflict = () =>
  new HTTPException(409, {
    message: "Forwarding delivery changed. Refresh its receipt before acting again.",
  });
function publicDomain(env: AppBindings) {
  return routingPublicDomain(env);
}
function devSender(env: AppBindings) {
  return (
    env.APP_ENV === "development" && (!env.EMAIL_PROVIDER || env.EMAIL_PROVIDER === "dev-mailbox")
  );
}
export async function ownedForwardDelivery(
  db: Database,
  orgId: string,
  id: string,
): Promise<Delivery> {
  const [row] = await db
    .select()
    .from(forwardDelivery)
    .where(and(eq(forwardDelivery.id, id), eq(forwardDelivery.organizationId, orgId)))
    .limit(1);
  if (!row) throw new HTTPException(404, { message: "Forwarding delivery not found." });
  return row;
}
function backoff(attempts: number, reason: string) {
  const day = 24 * 60 * 60 * 1000;
  const base = reason === "provider_daily_limit" ? day : 60 * 1000;
  return Math.min(day, base * 2 ** Math.max(0, attempts - 1));
}
/** Same rule as arrival: only a marker this installation signed for this
 * workspace is a loop. A sender-written header is preserved content. */
const HEADER_BYTES = 256 * 1024;
/** The first 256 KiB of a stored original, enough for `suppression`. */
async function originalHeaders(env: AppBindings, original: { objectKey: string; size: number }) {
  const object = await fileBucket(env).get(original.objectKey, {
    range: { offset: 0, length: Math.min(original.size, HEADER_BYTES) },
  });
  if (!object || object.size !== original.size)
    throw new HTTPException(503, { message: "Original message storage is unavailable." });
  return new Uint8Array(await object.arrayBuffer());
}
async function suppression(env: AppBindings, organizationId: string, raw: Uint8Array) {
  const prefix = new TextDecoder().decode(raw.subarray(0, HEADER_BYTES));
  let end = prefix.indexOf("\r\n\r\n");
  if (end < 0) end = prefix.indexOf("\n\n");
  if (end < 0) return "invalid_source";
  const headers = prefix.slice(0, end);
  const markers = [...headers.matchAll(/^x-senlo-forwarded[ \t]*:([^\r\n]*)/gim)].map(
    (match) => match[1]!,
  );
  if (await verifiedForwardLoop(env, organizationId, markers)) return "loop_detected";
  if ((headers.match(/^received\s*:/gim)?.length ?? 0) >= 50) return "hop_limit";
  return null;
}
/** This predicate is evaluated inside the sending/retry transition itself.
 * Policy edits, domain revocation and exact-address precedence cannot race a
 * prior read and authorize an obsolete forwarding snapshot.
 */
async function liveAuthority(env: AppBindings, row: Delivery) {
  if (
    (env.MAIL_DOMAIN || routingPublicDomain(env)) &&
    [env.MAIL_DOMAIN?.toLowerCase(), routingPublicDomain(env)].includes(
      row.addressSnapshot.slice(row.addressSnapshot.lastIndexOf("@") + 1).toLowerCase(),
    )
  )
    return false;
  if (
    !(await currentForwardDeliveryAuthority(
      createDb(env.DB),
      row.organizationId,
      row,
      publicDomain(env),
    ))
  )
    return false;
  if (!devSender(env)) {
    const sender = await resolveMailRecipient(
      createDb(env.DB),
      row.envelopeFrom,
      publicDomain(env),
    );
    if (!sender || sender.id !== row.mailboxId || sender.organizationId !== row.organizationId)
      return false;
  }
  return true;
}
async function settle(
  db: Database,
  row: Delivery,
  token: string,
  phase: "preparing" | "sending",
  changes: Partial<typeof forwardDelivery.$inferInsert>,
  now: number,
) {
  return db
    .update(forwardDelivery)
    .set({
      ...changes,
      phase: "idle",
      leaseUntil: 0,
      attemptToken: null,
      revision: sql`${forwardDelivery.revision} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(forwardDelivery.id, row.id),
        eq(forwardDelivery.organizationId, row.organizationId),
        eq(forwardDelivery.state, "processing"),
        eq(forwardDelivery.phase, phase),
        eq(forwardDelivery.attemptToken, token),
      ),
    )
    .returning();
}
async function sendWithDeadline(
  transport: ForwardTransport,
  input: Parameters<ForwardTransport["send"]>[0],
  milliseconds: number,
) {
  return outboundDeadline(
    "mail.forward_send",
    "cloudflare-email-binding",
    transport.send(input),
    milliseconds,
  );
}
async function processOne(
  env: AppBindings,
  selected: Delivery,
  transport: ForwardTransport,
  clock: () => number,
  timeout: number,
  log?: Logger,
) {
  assertLiveService(env);
  const db = createDb(env.DB);
  let row = selected,
    now = clock();
  if (row.state === "processing") {
    const safe = row.phase === "preparing";
    const [recovered] = await db
      .update(forwardDelivery)
      .set({
        state: safe ? "retry" : "unknown",
        phase: "idle",
        leaseUntil: 0,
        attemptToken: null,
        nextAttemptAt: now,
        reason: safe ? "lease_expired_preparing" : "lease_expired_sending",
        revision: sql`${forwardDelivery.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(forwardDelivery.id, row.id),
          eq(forwardDelivery.organizationId, row.organizationId),
          eq(forwardDelivery.state, "processing"),
          lte(forwardDelivery.leaseUntil, now),
          eq(forwardDelivery.revision, row.revision),
        ),
      )
      .returning();
    if (!recovered || !safe) return;
    row = recovered;
  }
  if (row.attempts >= MAX_SEND_ATTEMPTS) {
    await db
      .update(forwardDelivery)
      .set({
        state: "failed",
        reason: "attempts_exhausted",
        phase: "idle",
        updatedAt: now,
        revision: sql`${forwardDelivery.revision} + 1`,
      })
      .where(
        and(
          eq(forwardDelivery.id, row.id),
          eq(forwardDelivery.organizationId, row.organizationId),
          inArray(forwardDelivery.state, ["pending", "retry"]),
          eq(forwardDelivery.revision, row.revision),
        ),
      );
    return;
  }
  if (await sendingStopped(env.DB, row.organizationId)) {
    await db
      .update(forwardDelivery)
      .set({
        reason: "sending_stopped",
        nextAttemptAt: now + STOPPED_RECHECK_MS,
        revision: sql`${forwardDelivery.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(forwardDelivery.id, row.id),
          eq(forwardDelivery.organizationId, row.organizationId),
          inArray(forwardDelivery.state, ["pending", "retry"]),
          eq(forwardDelivery.revision, row.revision),
        ),
      );
    return;
  }
  const token = crypto.randomUUID();
  const [claimed] = await db
    .update(forwardDelivery)
    .set({
      state: "processing",
      phase: "preparing",
      attemptToken: token,
      leaseUntil: now + LEASE_MS,
      revision: sql`${forwardDelivery.revision} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(forwardDelivery.id, row.id),
        eq(forwardDelivery.organizationId, row.organizationId),
        inArray(forwardDelivery.state, ["pending", "retry"]),
        lte(forwardDelivery.nextAttemptAt, now),
        eq(forwardDelivery.revision, row.revision),
      ),
    )
    .returning();
  if (!claimed) return;
  row = claimed;
  let wire: Uint8Array;
  let authority: Awaited<ReturnType<typeof prepareForwardDeliveryAuthority>>;
  try {
    if (!(await liveAuthority(env, row))) {
      await settle(
        db,
        row,
        token,
        "preparing",
        { state: "cancelled", reason: "authority_changed" },
        clock(),
      );
      return;
    }
    authority = await prepareForwardDeliveryAuthority(env, row);
    if (!row.mailId) throw new HTTPException(404);
    const original = await ownedOriginal(env, row.organizationId, row.mailId);
    // An original over the provider limit can never be sent: decide from its
    // recorded size and a ranged read of its headers, never the whole file.
    const tooLarge = original.size > MAX_FORWARD_BYTES;
    const raw = tooLarge
      ? await originalHeaders(env, original)
      : await originalBytes(env, original);
    const suppressed = await suppression(env, row.organizationId, raw);
    if (suppressed) {
      await settle(
        db,
        row,
        token,
        "preparing",
        { state: suppressed === "invalid_source" ? "failed" : "suppressed", reason: suppressed },
        clock(),
      );
      return;
    }
    if (tooLarge) throw new ForwardRefusal("content_too_large");
    wire = await forwardWireBytes(env, raw, row);
    try {
      await transport.prepare();
    } catch (error) {
      throw error instanceof ForwardRefusal ? error : new ForwardRefusal("transport_unconfigured");
    }
  } catch (error) {
    const reason =
      error instanceof ForwardRefusal
        ? error.reason
        : error instanceof HTTPException && error.status === 404
          ? "source_unavailable"
          : "storage_unavailable";
    const retry = reason === "storage_unavailable";
    await settle(
      db,
      row,
      token,
      "preparing",
      {
        state: retry ? "retry" : "failed",
        reason,
        nextAttemptAt: clock() + backoff(row.attempts, reason),
      },
      clock(),
    );
    return;
  }
  now = clock();
  const [sending] = await db
    .update(forwardDelivery)
    .set({
      phase: "sending",
      attempts: row.attempts + 1,
      leaseUntil: now + LEASE_MS,
      revision: sql`${forwardDelivery.revision} + 1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(forwardDelivery.id, row.id),
        eq(forwardDelivery.organizationId, row.organizationId),
        eq(forwardDelivery.state, "processing"),
        eq(forwardDelivery.phase, "preparing"),
        eq(forwardDelivery.attemptToken, token),
        eq(forwardDelivery.revision, row.revision),
        sql`${forwardDelivery.leaseUntil} > ${now}`,
        authority,
        sql`NOT EXISTS (SELECT 1 FROM operator_restriction r WHERE r.kind = 'sending_stop' AND r.subject_id = ${row.organizationId} AND r.lifted_at IS NULL)`,
      ),
    )
    .returning();
  if (!sending) {
    if (await sendingStopped(env.DB, row.organizationId)) {
      await settle(
        db,
        row,
        token,
        "preparing",
        { state: "retry", reason: "sending_stopped", nextAttemptAt: clock() + STOPPED_RECHECK_MS },
        clock(),
      );
      return;
    }
    const current = await ownedForwardDelivery(db, row.organizationId, row.id);
    const expired = current.leaseUntil <= clock();
    await settle(
      db,
      row,
      token,
      "preparing",
      {
        state: expired ? "retry" : "cancelled",
        reason: expired ? "lease_expired_preparing" : "authority_changed",
        nextAttemptAt: clock(),
      },
      clock(),
    );
    return;
  }
  let receipt: { messageId: string };
  try {
    receipt = await sendWithDeadline(
      transport,
      { deliveryId: row.id, from: row.envelopeFrom, to: row.addressSnapshot, raw: wire },
      timeout,
    );
    if (
      typeof receipt.messageId !== "string" ||
      !receipt.messageId ||
      receipt.messageId.length > 998
    )
      throw new Error("Missing forwarding receipt.");
  } catch (error) {
    const refusal = error instanceof ForwardRefusal;
    if (!refusal) {
      const fields = outboundFailureFields(error, "cloudflare-email-binding");
      if (typeof fields.reason === "string")
        log?.error("mail.forward_send_failed", { job: "mail.forward_send", ...fields });
    }
    const retry = refusal && error.retryable && sending.attempts < MAX_SEND_ATTEMPTS;
    const reason = refusal ? error.reason : "provider_unknown";
    await settle(
      db,
      sending,
      token,
      "sending",
      {
        state: !refusal ? "unknown" : retry ? "retry" : "failed",
        reason,
        nextAttemptAt: clock() + backoff(sending.attempts, reason),
      },
      clock(),
    );
    return;
  }
  // A lost commit receipt must leave sending intact for lease recovery. Never
  // wrap this write in the provider-error path or infer a safe resend from it.
  await settle(
    db,
    sending,
    token,
    "sending",
    { state: "sent", reason: null, providerMessageId: receipt.messageId },
    clock(),
  );
}
export async function processForwardDeliveries(
  env: AppBindings,
  options: {
    limit?: number;
    transport?: ForwardTransport;
    now?: number;
    sendTimeoutMs?: number;
    deliveryIds?: string[];
    organizationId?: string;
    log?: Logger;
  } = {},
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    clock = () => options.now ?? Date.now(),
    now = clock();
  const ids = options.deliveryIds === undefined ? undefined : [...new Set(options.deliveryIds)];
  if (ids && ids.length > 20)
    throw new Error("A targeted forwarding batch supports at most 20 delivery IDs.");
  if (ids && !ids.length) return { processed: 0 };
  const limit = Math.min(5, Math.max(1, Math.floor(options.limit ?? 1)));
  const due = await db
    .select()
    .from(forwardDelivery)
    .where(
      and(
        or(
          and(
            inArray(forwardDelivery.state, ["pending", "retry"]),
            lte(forwardDelivery.nextAttemptAt, now),
          ),
          and(eq(forwardDelivery.state, "processing"), lte(forwardDelivery.leaseUntil, now)),
        ),
        options.organizationId === undefined
          ? undefined
          : eq(forwardDelivery.organizationId, options.organizationId),
        ids ? inArray(forwardDelivery.id, ids) : undefined,
      ),
    )
    .orderBy(asc(forwardDelivery.nextAttemptAt), asc(forwardDelivery.id))
    .limit(limit);
  const transport = options.transport ?? createForwardTransport(env);
  for (const row of due)
    await processOne(
      env,
      row,
      transport,
      clock,
      Math.max(1, Math.min(options.sendTimeoutMs ?? 30000, 30000)),
      options.log,
    );
  return { processed: due.length };
}
export async function retryForwardDelivery(
  env: AppBindings,
  orgId: string,
  id: string,
  revision: number,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    row = await ownedForwardDelivery(db, orgId, id),
    now = Date.now();
  if (row.revision !== revision || !canRetryForwardDelivery(row)) throw conflict();
  if (!(await liveAuthority(env, row))) throw conflict();
  const authority = await prepareForwardDeliveryAuthority(env, row);
  const [saved] = await db
    .update(forwardDelivery)
    .set({
      state: "retry",
      phase: "idle",
      reason: null,
      nextAttemptAt: now,
      leaseUntil: 0,
      attemptToken: null,
      revision: revision + 1,
      updatedAt: now,
    })
    .where(
      and(
        eq(forwardDelivery.id, id),
        eq(forwardDelivery.organizationId, orgId),
        eq(forwardDelivery.revision, revision),
        eq(forwardDelivery.state, "failed"),
        authority,
      ),
    )
    .returning();
  if (!saved) throw conflict();
  return saved;
}
/** Release queues a held copy only if current policy still authorizes it in the
 * same write; otherwise it is cancelled. Discard never sends. */
export async function reviewHeldForwardDelivery(
  env: AppBindings,
  orgId: string,
  id: string,
  input: { revision: number; decision: "release" | "discard" },
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    row = await ownedForwardDelivery(db, orgId, id),
    now = Date.now();
  if (row.revision !== input.revision || !canReviewForwardDelivery(row)) throw conflict();
  const authority =
    input.decision === "release" ? await prepareForwardDeliveryAuthority(env, row) : sql`0`;
  const [saved] = await db
    .update(forwardDelivery)
    .set({
      state: sql`CASE WHEN ${authority} THEN 'pending' ELSE 'cancelled' END`,
      reason: sql`CASE WHEN ${authority} THEN 'admin_released' ELSE ${
        input.decision === "release" ? "authority_changed" : "admin_discarded"
      } END`,
      nextAttemptAt: now,
      revision: input.revision + 1,
      updatedAt: now,
    })
    .where(
      and(
        eq(forwardDelivery.id, id),
        eq(forwardDelivery.organizationId, orgId),
        eq(forwardDelivery.revision, input.revision),
        eq(forwardDelivery.state, "held"),
        eq(forwardDelivery.spamBlocked, false),
      ),
    )
    .returning();
  if (!saved) throw conflict();
  return saved;
}
export async function resolveUnknownForwardDelivery(
  env: AppBindings,
  orgId: string,
  id: string,
  input: { revision: number; outcome: "sent" | "not_sent" },
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    row = await ownedForwardDelivery(db, orgId, id),
    now = Date.now();
  if (row.revision !== input.revision || row.state !== "unknown") throw conflict();
  const exhausted = input.outcome === "not_sent" && row.attempts >= MAX_SEND_ATTEMPTS;
  const authority = await prepareForwardDeliveryAuthority(env, row);
  const [saved] = await db
    .update(forwardDelivery)
    .set({
      state:
        input.outcome === "sent"
          ? "sent"
          : exhausted
            ? "failed"
            : sql`CASE WHEN ${authority} THEN 'retry' ELSE 'failed' END`,
      phase: "idle",
      reason:
        input.outcome === "sent"
          ? "admin_confirmed_sent"
          : exhausted
            ? "attempts_exhausted"
            : sql`CASE WHEN ${authority} THEN 'admin_confirmed_not_sent' ELSE 'operator_not_sent' END`,
      nextAttemptAt: now,
      leaseUntil: 0,
      attemptToken: null,
      revision: input.revision + 1,
      updatedAt: now,
    })
    .where(
      and(
        eq(forwardDelivery.id, id),
        eq(forwardDelivery.organizationId, orgId),
        eq(forwardDelivery.revision, input.revision),
        eq(forwardDelivery.state, "unknown"),
      ),
    )
    .returning();
  if (!saved) throw conflict();
  return saved;
}
