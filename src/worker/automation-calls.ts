// "Call an endpoint" (ADR 0251, docs/automations.md): queued at arrival with
// the automation's other actions, then POSTed as signed JSON from durable
// `automation_call` rows. The queue job and the minute cron both drain them,
// so a lost job or a crash only delays a call.

import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  ENDPOINT_EVENT,
  ENDPOINT_MAX_ATTEMPTS,
  ENDPOINT_TIMEOUT_MS,
  endpointRetryDelay,
  endpointText,
  endpointUrlProblem,
  type EndpointPayload,
} from "../core/automation-endpoint.ts";
import { appPath } from "../core/agent-results.ts";
import type { AutomationCall } from "../core/contracts/mail-filters.ts";
import { createCredentialVault } from "./credential-vault.ts";
import { createDb, type Database } from "./db/client.ts";
import {
  automationCall,
  category,
  mail,
  mailAttachment,
  mailbox,
  mailFilter,
} from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { enqueueMailJob } from "./mail-jobs.ts";
import { createLogger, errorSummary, type Logger } from "./observability/log.ts";
import { OutboundError, outboundFetch } from "./outbound.ts";
import { publicMailDomain } from "./public-mail.ts";
import { assertLiveService } from "./recovery-mode.ts";

/** How long one attempt may hold a call before another worker may take it. */
const LEASE_MS = 30_000;
/** Finished calls kept for the list. */
export const AUTOMATION_CALL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const hex = (bytes: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

/** A new signing secret: `whsec_` and 32 random bytes as hex. */
export function newEndpointSecret() {
  return `whsec_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
}

/** SHA-256 of an endpoint address, so a queued call can tell the address changed. */
export async function endpointDigest(url: string) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url)));
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" keyed by the secret>`. */
export async function endpointSignature(secret: string, body: string, unixSeconds: number) {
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
    new TextEncoder().encode(`${unixSeconds}.${body}`),
  );
  return `t=${unixSeconds},v1=${hex(mac)}`;
}

/** senlo's own host names; an automation never calls them or their subdomains. */
export function ownEndpointDomains(env: AppBindings) {
  let app: string | undefined;
  try {
    app = new URL(env.APP_URL).hostname;
  } catch {
    app = undefined;
  }
  let platform: string | undefined;
  try {
    platform = publicMailDomain(env);
  } catch {
    platform = undefined;
  }
  return [env.MAIL_DOMAIN, platform, app].filter((name): name is string => Boolean(name));
}

/** Refuses an address senlo will not call, with the reason as a 422. */
export function assertEndpointUrl(env: AppBindings, url: string | null) {
  if (!url) return;
  const problem = endpointUrlProblem(url, ownEndpointDomains(env));
  if (problem) throw new HTTPException(422, { message: problem });
}

/**
 * Secrets are sealed like other server-held integration secrets (ADR 0150):
 * an AES-GCM envelope under the `MAIL_OBJECT_KEY` ring, its own purpose label,
 * bound to the workspace, automation and secret generation. Local development
 * without that ring derives one from the auth secret; elsewhere the action is
 * unavailable without it.
 */
async function secretVault(env: AppBindings) {
  let ring = env.MAIL_OBJECT_KEY;
  if (!ring && env.APP_ENV === "development" && env.BETTER_AUTH_SECRET) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`senlo-automation-dev-ring|${env.BETTER_AUTH_SECRET}`),
    );
    ring = `1:${btoa(String.fromCharCode(...new Uint8Array(digest)))}`;
  }
  if (!ring)
    throw new HTTPException(503, { message: "Endpoint calls are not set up on this server." });
  return createCredentialVault(env, ring, {
    label: "senlo-automation-endpoint-secret-v1",
    kinds: ["endpoint"] as const,
    error: () => new HTTPException(503, { message: "The endpoint secret could not be read." }),
  });
}
const secretContext = (organizationId: string, filterId: string, generation: number) => ({
  organizationId,
  connectionId: filterId,
  generation,
  kind: "endpoint" as const,
});
export async function sealEndpointSecret(
  env: AppBindings,
  organizationId: string,
  filterId: string,
  generation: number,
  secret: string,
) {
  return (await secretVault(env)).seal(secret, secretContext(organizationId, filterId, generation));
}
async function openEndpointSecret(
  env: AppBindings,
  organizationId: string,
  filterId: string,
  generation: number,
  sealed: string,
) {
  return (await secretVault(env)).open(sealed, secretContext(organizationId, filterId, generation));
}

type CallRow = typeof automationCall.$inferSelect;
export function callView(row: CallRow): AutomationCall {
  return {
    id: row.id,
    mailId: row.mailId,
    state: row.state,
    attempts: row.attempts,
    responseStatus: row.responseStatus,
    error: row.error,
    nextAttemptAt: row.nextAttemptAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** The five newest calls of each automation in the workspace, newest first. */
export async function recentAutomationCalls(db: Database, orgId: string) {
  const ranked = db
    .select({
      id: automationCall.id,
      rank: sql<number>`row_number() OVER (PARTITION BY ${automationCall.filterId} ORDER BY ${automationCall.createdAt} DESC, ${automationCall.id} DESC)`.as(
        "rank",
      ),
    })
    .from(automationCall)
    .where(eq(automationCall.organizationId, orgId))
    .as("ranked");
  const rows = await db
    .select()
    .from(automationCall)
    .innerJoin(ranked, eq(ranked.id, automationCall.id))
    .where(lt(ranked.rank, 6))
    .orderBy(desc(automationCall.createdAt), desc(automationCall.id));
  const calls = new Map<string, AutomationCall[]>();
  for (const { automation_call: row } of rows) {
    const list = calls.get(row.filterId) ?? [];
    list.push(callView(row));
    calls.set(row.filterId, list);
  }
  return calls;
}

/**
 * Statements that queue one call per endpoint automation in `plan`, for the
 * batch that applies the plan. Each inserts only when the message now records
 * this plan's filter run, the automation is still on with the same revision and
 * address, and no call exists yet for that automation and message.
 */
export async function queueAutomationCalls(
  db: Database,
  orgId: string,
  mailId: string,
  /** The filter ID this plan writes; a concurrent run that lost queues nothing. */
  filterId: string,
  endpoints: readonly { id: string; revision: number; url: string }[],
  now: number,
) {
  // Builders are thenables: digest first, then return them unrun for the batch.
  const digests = await Promise.all(endpoints.map((endpoint) => endpointDigest(endpoint.url)));
  return endpoints.map((endpoint, index) => {
    const id = crypto.randomUUID(),
      digest = digests[index]!;
    return db
      .insert(automationCall)
      .select(
        sql`SELECT ${id}, ${orgId}, f.id, ${mailId}, ${digest}, 'pending', 0, ${now}, 0, NULL, NULL, ${now}, ${now}
          FROM mail_filter f WHERE f.id=${endpoint.id} AND f.organization_id=${orgId}
          AND f.revision=${endpoint.revision} AND f.enabled=1 AND f.endpoint_url=${endpoint.url}
          AND EXISTS(SELECT 1 FROM mail m WHERE m.id=${mailId} AND m.organization_id=${orgId} AND m.filter_id=${filterId})`,
      )
      .onConflictDoNothing()
      .returning({ id: automationCall.id });
  });
}

/** Starts calls right away: through the mail job queue, or in this invocation. */
export async function dispatchAutomationCalls(
  env: AppBindings,
  organizationId: string,
  callIds: readonly string[],
  log: Logger,
  options: { fetch?: typeof fetch } = {},
) {
  if (!callIds.length) return;
  if (
    await enqueueMailJob(
      env,
      { kind: "automation_call", organizationId, callIds: [...callIds] },
      log,
    )
  )
    return;
  await processAutomationCalls(env, { organizationId, callIds, log, fetch: options.fetch });
}

/** Owners and admins retry a failed call from its first attempt. */
export async function retryAutomationCall(
  db: Database,
  orgId: string,
  userId: string,
  id: string,
  now = Date.now(),
) {
  const [row] = await db
    .update(automationCall)
    .set({
      state: "pending",
      attempts: 0,
      nextAttemptAt: now,
      leaseUntil: 0,
      error: null,
      responseStatus: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(automationCall.id, id),
        eq(automationCall.organizationId, orgId),
        eq(automationCall.state, "failed"),
        sql`EXISTS(SELECT 1 FROM member m WHERE m.organization_id=${orgId} AND m.user_id=${userId}
          AND (instr(','||m.role||',',',owner,')>0 OR instr(','||m.role||',',',admin,')>0))`,
      ),
    )
    .returning();
  if (row) return callView(row);
  const [exists] = await db
    .select({ id: automationCall.id })
    .from(automationCall)
    .where(and(eq(automationCall.id, id), eq(automationCall.organizationId, orgId)))
    .limit(1);
  if (!exists) throw new HTTPException(404, { message: "Call not found." });
  throw new HTTPException(409, { message: "Only a failed call can be tried again." });
}

type Outcome =
  | { state: "delivered"; status: number }
  | { state: "retry" | "failed"; error: NonNullable<CallRow["error"]>; status?: number }
  | { state: "cancelled"; error: NonNullable<CallRow["error"]> };

/** What one attempt's answer means. Only 2xx delivers; 429, 5xx and network
 * failures retry; a redirect is never followed; any other status fails. */
export function classifyEndpointResponse(status: number): Outcome {
  if (status >= 200 && status < 300) return { state: "delivered", status };
  if (status >= 300 && status < 400) return { state: "failed", error: "redirect", status };
  if (status === 429 || status >= 500) return { state: "retry", error: "status", status };
  return { state: "failed", error: "status", status };
}

async function attempt(
  env: AppBindings,
  db: Database,
  call: CallRow,
  now: number,
  doFetch: typeof fetch | undefined,
): Promise<Outcome> {
  const [[filter], [message]] = await db.batch([
    db
      .select({
        id: mailFilter.id,
        name: mailFilter.name,
        enabled: mailFilter.enabled,
        endpointUrl: mailFilter.endpointUrl,
        endpointSecret: mailFilter.endpointSecret,
        generation: mailFilter.endpointSecretGeneration,
      })
      .from(mailFilter)
      .where(
        and(eq(mailFilter.id, call.filterId), eq(mailFilter.organizationId, call.organizationId)),
      )
      .limit(1),
    db
      .select({
        id: mail.id,
        mailbox: mailbox.address,
        to: mail.to,
        headerTo: mail.headerTo,
        cc: mail.cc,
        from: mail.from,
        senderName: mail.senderName,
        subject: mail.subject,
        text: mail.text,
        contentTruncated: mail.contentTruncated,
        receivedAt: mail.receivedAt,
        folder: mail.folder,
        spamVerdict: mail.spamVerdict,
        senderDmarc: mail.senderDmarc,
        categoryId: mail.categoryId,
        // A subquery, not a join: two `id` columns would collide in the row.
        categoryName: sql<
          string | null
        >`(SELECT c.name FROM ${category} c WHERE c.id = ${mail.categoryId})`,
      })
      .from(mail)
      .innerJoin(mailbox, eq(mailbox.id, mail.mailboxId))
      .where(and(eq(mail.id, call.mailId), eq(mail.organizationId, call.organizationId)))
      .limit(1),
  ]);
  if (!message) return { state: "cancelled", error: "message_gone" };
  if (message.spamVerdict === "spam" || message.folder === "spam")
    return { state: "cancelled", error: "message_gone" };
  if (
    !filter?.enabled ||
    !filter.endpointUrl ||
    (await endpointDigest(filter.endpointUrl)) !== call.endpointDigest
  )
    return { state: "cancelled", error: "automation_changed" };
  if (endpointUrlProblem(filter.endpointUrl, ownEndpointDomains(env)))
    return { state: "failed", error: "unsafe_address" };
  let secret: string;
  try {
    if (!filter.endpointSecret) throw new Error("No secret.");
    secret = await openEndpointSecret(
      env,
      call.organizationId,
      filter.id,
      filter.generation,
      filter.endpointSecret,
    );
  } catch {
    return { state: "failed", error: "secret_unavailable" };
  }
  const files = await db
    .select({ name: mailAttachment.filename, type: mailAttachment.type, size: mailAttachment.size })
    .from(mailAttachment)
    .where(
      and(
        eq(mailAttachment.mailId, message.id),
        eq(mailAttachment.state, "ready"),
        eq(mailAttachment.disposition, "attachment"),
      ),
    )
    .limit(100);
  const body = endpointText(message.text);
  const payload: EndpointPayload = {
    type: ENDPOINT_EVENT,
    id: call.id,
    createdAt: new Date(call.createdAt).toISOString(),
    automation: { id: filter.id, name: filter.name },
    message: {
      id: message.id,
      url: new URL(appPath(call.organizationId, "mail", message.id), env.APP_URL).toString(),
      mailbox: message.mailbox,
      deliveredTo: message.to,
      receivedAt: message.receivedAt,
      from: { address: message.from, name: message.senderName },
      to: message.headerTo,
      cc: message.cc
        .split(",")
        .map((address) => address.trim())
        .filter(Boolean),
      subject: message.subject,
      category:
        message.categoryId && message.categoryName
          ? { id: message.categoryId, name: message.categoryName }
          : null,
      text: body.text,
      // Arrival already stores at most 100,000 characters and marks a cut.
      textTruncated: body.truncated || message.contentTruncated,
      attachments: files,
      senderAuthentication: { dmarc: message.senderDmarc },
    },
  };
  const json = JSON.stringify(payload);
  let response: Response;
  try {
    response = await outboundFetch("automation.call", filter.endpointUrl, {
      method: "POST",
      redirect: "manual",
      timeoutMs: ENDPOINT_TIMEOUT_MS,
      fetch: doFetch,
      headers: {
        "content-type": "application/json",
        "user-agent": "senlo-automations/1",
        "senlo-event": ENDPOINT_EVENT,
        "senlo-delivery": call.id,
        "senlo-signature": await endpointSignature(secret, json, Math.floor(now / 1000)),
      },
      body: json,
    });
  } catch (error) {
    const timedOut = error instanceof OutboundError && error.reason.startsWith("timed out");
    return { state: "retry", error: timedOut ? "timeout" : "network" };
  }
  // The answer's body is never read.
  await response.body?.cancel().catch(() => {});
  return classifyEndpointResponse(response.status);
}

/**
 * Claims due calls (`callIds`, or any due in `organizationId` or anywhere)
 * and makes one attempt each. A claim is a lease: a worker that dies
 * mid-attempt leaves the call to the next sweep after `LEASE_MS`.
 */
export async function processAutomationCalls(
  env: AppBindings,
  options: {
    organizationId?: string;
    callIds?: readonly string[];
    limit?: number;
    log?: Logger;
    now?: () => number;
    fetch?: typeof fetch;
  } = {},
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    clock = options.now ?? Date.now,
    log = options.log ?? createLogger({ env: env.APP_ENV }),
    start = clock();
  // An attempt whose invocation died leaves its row `sending` past the lease.
  // It is claimed again only while attempts remain; after the last it fails.
  const abandoned = await db
    .update(automationCall)
    .set({ state: "failed", error: "timeout", leaseUntil: 0, updatedAt: start })
    .where(
      and(
        eq(automationCall.state, "sending"),
        lt(automationCall.leaseUntil, start),
        gte(automationCall.attempts, ENDPOINT_MAX_ATTEMPTS),
        options.organizationId
          ? eq(automationCall.organizationId, options.organizationId)
          : undefined,
      ),
    )
    .returning({ id: automationCall.id });
  for (const { id } of abandoned) log.warn("automation.call_gave_up", { callId: id });
  const due = or(
    and(eq(automationCall.state, "pending"), sql`${automationCall.nextAttemptAt} <= ${start}`),
    and(
      eq(automationCall.state, "sending"),
      lt(automationCall.leaseUntil, start),
      lt(automationCall.attempts, ENDPOINT_MAX_ATTEMPTS),
    ),
  );
  const candidates = await db
    .select({ id: automationCall.id })
    .from(automationCall)
    .where(
      and(
        due,
        options.organizationId
          ? eq(automationCall.organizationId, options.organizationId)
          : undefined,
        options.callIds ? inArray(automationCall.id, [...options.callIds]) : undefined,
      ),
    )
    .orderBy(automationCall.nextAttemptAt)
    .limit(options.limit ?? 10);
  const results = { delivered: 0, retrying: 0, failed: 0, cancelled: 0 };
  for (const { id } of candidates) {
    const now = clock();
    const [call] = await db
      .update(automationCall)
      .set({
        state: "sending",
        attempts: sql`${automationCall.attempts} + 1`,
        leaseUntil: now + LEASE_MS,
        updatedAt: now,
      })
      .where(
        and(
          eq(automationCall.id, id),
          or(
            and(
              eq(automationCall.state, "pending"),
              sql`${automationCall.nextAttemptAt} <= ${now}`,
            ),
            and(
              eq(automationCall.state, "sending"),
              lt(automationCall.leaseUntil, now),
              lt(automationCall.attempts, ENDPOINT_MAX_ATTEMPTS),
            ),
          ),
        ),
      )
      .returning();
    if (!call) continue;
    let outcome: Outcome;
    try {
      outcome = await attempt(env, db, call, now, options.fetch);
    } catch (error) {
      log.warn("automation.call_failed", { callId: call.id, ...errorSummary(error) });
      outcome = { state: "retry", error: "network" };
    }
    const finished = clock();
    const retry = outcome.state === "retry" && call.attempts < ENDPOINT_MAX_ATTEMPTS;
    const state = outcome.state === "retry" ? (retry ? "pending" : "failed") : outcome.state;
    const delay = retry ? endpointRetryDelay(call.attempts) : 0;
    const [saved] = await db
      .update(automationCall)
      .set({
        state,
        leaseUntil: 0,
        nextAttemptAt: retry ? finished + delay * 1000 : call.nextAttemptAt,
        responseStatus: "status" in outcome ? (outcome.status ?? null) : null,
        error: outcome.state === "delivered" ? null : outcome.error,
        updatedAt: finished,
      })
      .where(
        and(
          eq(automationCall.id, call.id),
          eq(automationCall.state, "sending"),
          eq(automationCall.attempts, call.attempts),
        ),
      )
      .returning({ id: automationCall.id });
    if (!saved) continue;
    if (state === "delivered") results.delivered++;
    else if (state === "pending") results.retrying++;
    else if (state === "failed") results.failed++;
    else results.cancelled++;
    log.info("automation.call", {
      callId: call.id,
      filterId: call.filterId,
      attempts: call.attempts,
      outcome: state,
      ...("status" in outcome && outcome.status !== undefined
        ? { httpStatus: outcome.status }
        : {}),
      ...(outcome.state !== "delivered" ? { reason: outcome.error } : {}),
    });
    if (state === "failed") log.warn("automation.call_gave_up", { callId: call.id });
    // The minute sweep retries anyway; a delayed job only makes it punctual.
    if (retry && env.MAIL_JOBS)
      await env.MAIL_JOBS.send(
        { kind: "automation_call", organizationId: call.organizationId, callIds: [call.id] },
        { contentType: "json", delaySeconds: delay },
      ).catch(() => {});
  }
  return results;
}

/** Nightly: drops finished calls older than the retention window. */
export async function pruneAutomationCalls(env: AppBindings, now = Date.now()) {
  const db = createDb(env.DB);
  const removed = await db
    .delete(automationCall)
    .where(
      and(
        inArray(automationCall.state, ["delivered", "failed", "cancelled"]),
        lt(automationCall.updatedAt, now - AUTOMATION_CALL_RETENTION_MS),
      ),
    )
    .returning({ id: automationCall.id });
  return { removed: removed.length };
}
