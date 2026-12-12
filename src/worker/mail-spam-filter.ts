import { and, eq, gt, lte, ne, sql } from "drizzle-orm";
import { createDb } from "./db/client.ts";
import { mail, mailSenderRule } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { mailAiEnabled } from "./mail-ai.ts";
import {
  applyArrivalFilters,
  arrivalFilterPlan,
  arrivalFilterReads,
  manuallyFiled,
} from "./mail-filters.ts";
import { classifyMessage, ownedMail } from "./mail-service.ts";
import { automaticSpamStatements, senderKey } from "./mail-spam.ts";
import { createLogger, errorSummary, type Logger } from "./observability/log.ts";
import { operatorRoleTarget } from "./public-mail.ts";
import { assertLiveService } from "./recovery-mode.ts";

/** Automatic categorisation calls one workspace may start per UTC day (ADR 0165).
 * Mail beyond it stays in Inbox without a category or spam verdict. */
export const DAILY_CLASSIFICATION_BUDGET = 500;
/** Earlier arrivals from one From address within an hour that count as a flood. */
export const SENDER_FLOOD_LIMIT = 20;
export const SENDER_FLOOD_WINDOW_MS = 60 * 60 * 1000;
/** Spam probability that moves mail to Spam; lower when Cloudflare reports DMARC failure. */
// One bar for every unverified sender. A lower bar after a DMARC failure (ADR 0165)
// never took effect in production and is not supported by measured scores (ADR 0225).
export const SPAM_THRESHOLD = 0.9;

export type SenderDmarc = "unknown" | "pass" | "fail" | "none";

/** Cloudflare's receiving hop: `Received: ... by mx.cloudflare.net ...`. */
const CLOUDFLARE_HOP = /(?:^|\s)by\s+(?:[a-z0-9-]+\.)*cloudflare(?:-email)?\.net(?=[\s;(]|$)/i;

type TraceHeader = { key: string; value: string };
const named = (header: TraceHeader, name: string) => header.key.toLowerCase() === name;
// RFC 8601 comments may contain ';'. Nested comments are not expected here.
const uncommented = (value: string) => value.replace(/\([^()]*\)/g, " ");
const arcInstance = (value: string) => {
  const match = /^\s*i\s*=\s*(\d+)\s*(?:;|$)/.exec(value);
  return match ? Number(match[1]) : undefined;
};
/** DKIM-style tags as a verifier reads them (RFC 6376): names are case-sensitive,
 * whitespace inside a value is ignored, and a repeated name is invalid. */
function sealTags(value: string) {
  const tags = new Map<string, string>();
  for (const part of value.split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    const name = part.slice(0, at).trim();
    if (tags.has(name)) return undefined;
    tags.set(name, part.slice(at + 1).replace(/\s+/g, ""));
  }
  // A look-alike name in another case would be ignored by the verifier, not by a reader.
  const names = [...tags.keys()].map((name) => name.toLowerCase());
  return new Set(names).size === names.length ? tags : undefined;
}
/** The one `dmarc=` result of a results header; two of them are ambiguous. */
function dmarcResult(results: readonly string[]) {
  const parts = results.filter((result) => /^dmarc\s*=/i.test(result));
  const part = parts.length === 1 ? parts[0] : undefined;
  return {
    result: part ? /^dmarc\s*=\s*([a-z]+)/i.exec(part)?.[1]?.toLowerCase() : undefined,
    from: part
      ? /(?:^|\s)header\.from\s*=\s*"?([^\s";]+)/i.exec(part)?.[1]?.toLowerCase()
      : undefined,
  };
}

/** Trace fields Email Routing writes between its Received header and its results. */
const CLOUDFLARE_TRACE = new Set([
  "arc-seal",
  "arc-message-signature",
  "arc-authentication-results",
  "received-spf",
]);
/** Forwarders whose sealed results count when Cloudflare validated the ARC chain. */
const TRUSTED_FORWARDERS = ["protonmail.ch", "google.com"];

/** Cloudflare's own Authentication-Results (authserv-id `mx.cloudflare.net`), found
 * only where Email Routing writes it: directly below its topmost Received header,
 * after its ARC set and Received-SPF, or above that header. Everything else,
 * and everything when Cloudflare added no hop, is sender content (ADR 0165, 0225). */
function cloudflareResults(headers: readonly TraceHeader[]) {
  const hop = headers.findIndex((header) => named(header, "received"));
  if (hop < 0 || !CLOUDFLARE_HOP.test(headers[hop]!.value.replace(/\s+/g, " "))) return undefined;
  let own = headers.slice(0, hop),
    rest = headers.slice(hop + 1),
    header = own.find((candidate) => named(candidate, "authentication-results"));
  if (!header) {
    let end = hop + 1;
    while (end < headers.length && CLOUDFLARE_TRACE.has(headers[end]!.key.toLowerCase())) end++;
    // A result straight under the hop, with none of Cloudflare's trace fields, is not its layout.
    if (end === hop + 1 || !headers[end] || !named(headers[end]!, "authentication-results"))
      return undefined;
    header = headers[end]!;
    own = headers.slice(hop + 1, end);
    rest = headers.slice(end + 1);
  }
  const [authserv = "", ...results] = uncommented(header.value).split(";");
  if (authserv.trim().split(/\s+/)[0]?.toLowerCase() !== "mx.cloudflare.net") return undefined;
  return { results: results.map((part) => part.trim()), own, rest };
}

/** A forwarder's own DMARC result for the message, when it can be trusted: Cloudflare
 * validated the ARC chain (`arc=pass`), and the set just before Cloudflare's was sealed
 * by a trusted forwarder. Forwarding breaks the sender's signature, so Cloudflare
 * reports a failure for mail the forwarder had verified. */
function forwardedDmarc(found: NonNullable<ReturnType<typeof cloudflareResults>>) {
  const chain = found.results.filter((result) => /^arc\s*=/i.test(result));
  if (chain.length !== 1 || !/^arc\s*=\s*pass(?:\s|$)/i.test(chain[0]!)) return undefined;
  // Cloudflare's own seal must say the chain it received was valid.
  const seals = found.own.filter((header) => named(header, "arc-seal"));
  const sealed = seals.length === 1 ? sealTags(seals[0]!.value) : undefined;
  const cloudflare = Number(sealed?.get("i"));
  if (
    sealed?.get("cv") !== "pass" ||
    sealed.get("d") !== "cloudflare-email.net" ||
    !Number.isSafeInteger(cloudflare) ||
    cloudflare < 2
  )
    return undefined;
  const previous = (name: string) =>
    found.rest.filter(
      (header) => named(header, name) && arcInstance(header.value) === cloudflare - 1,
    );
  const [seal, ...moreSeals] = previous("arc-seal");
  const [report, ...moreReports] = previous("arc-authentication-results");
  if (!seal || !report || moreSeals.length || moreReports.length) return undefined;
  const sealer = sealTags(seal.value)?.get("d")?.toLowerCase();
  if (!sealer || !TRUSTED_FORWARDERS.some((d) => sealer === d || sealer.endsWith(`.${d}`)))
    return undefined;
  // Quoted strings and stray parentheses can hide or inject a result; a forwarder's
  // header that carries either is not read.
  const text = uncommented(report.value);
  if (/["()]/.test(text)) return undefined;
  // `i=N; authserv-id; results…`
  return dmarcResult(
    text
      .split(";")
      .slice(2)
      .map((part) => part.trim()),
  );
}

/** The sender check for one arrival. A pass needs one From header whose domain is the
 * one the result names: Cloudflare's own result, or a trusted forwarder's sealed one.
 * Otherwise Cloudflare's failure or absence stands. */
export function cloudflareDmarc(
  headers: readonly { key: string; value: string }[],
  from: string,
): SenderDmarc {
  const found = cloudflareResults(headers);
  if (!found) return "unknown";
  const own = dmarcResult(found.results);
  const address = from.trim().toLowerCase();
  const domain = address.slice(address.lastIndexOf("@") + 1);
  const oneFrom =
    headers.filter((header) => named(header, "from")).length === 1 &&
    Boolean(domain) &&
    address.includes("@");
  if (own.result !== "pass") {
    const forwarded = forwardedDmarc(found);
    if (forwarded?.result === "pass" && forwarded.from === domain && oneFrom) return "pass";
    return own.result === "fail" || own.result === "none" ? own.result : "unknown";
  }
  return oneFrom && own.from === domain ? "pass" : "unknown";
}

/** Atomically admits one automatic model call against today's workspace
 * budget, only while the workspace has AI on (ADR 0176): one statement checks
 * both right before the model runs. */
async function admitClassification(env: AppBindings, orgId: string, now: number) {
  const day = new Date(now).toISOString().slice(0, 10);
  const admitted = await env.DB.prepare(
    `INSERT INTO mail_classification_budget (organization_id, day, used)
     SELECT ?1, ?2, 1 WHERE NOT EXISTS (SELECT 1 FROM workspace_ai_setting w
       WHERE w.organization_id = ?1 AND w.mail_ai = 0)
     ON CONFLICT(organization_id) DO UPDATE
       SET used = CASE WHEN day = excluded.day THEN used + 1 ELSE 1 END, day = excluded.day
       WHERE day != excluded.day OR used < ?3
     RETURNING used`,
  )
    .bind(orgId, day, DAILY_CLASSIFICATION_BUDGET)
    .first<{ used: number }>();
  return admitted !== null;
}
/** A failed attempt returns its slot, so queue retries of one message do not
 * spend the workspace's daily budget several times. */
async function refundClassification(env: AppBindings, orgId: string, now: number) {
  await env.DB.prepare(
    "UPDATE mail_classification_budget SET used = used - 1 WHERE organization_id = ? AND day = ? AND used > 0",
  )
    .bind(orgId, new Date(now).toISOString().slice(0, 10))
    .run();
}

export type CategoriseOutcome =
  | "spam_model"
  | "spam_sender_blocked"
  | "spam_flood"
  | "classified"
  | "skipped_flood"
  | "skipped_budget"
  | "skipped_unavailable"
  | "skipped_ai_off"
  | "skipped_operator_role"
  | "skipped_not_incoming"
  | "already_classified";

/** Automatic categorisation for one retained incoming copy, with the built-in
 * spam verdict answered by the same model call. Deterministic rules run first
 * and skip the model; anything uncertain stays in Inbox (fail open). The
 * workspace's filters (ADR 0233) act once the spam question is settled: the
 * copy stayed in Inbox after the model answered, or no model answer is coming
 * (AI unbound or off, the budget spent, or `finalAttempt` after a failure).
 * A failed call that will be retried applies no filter. */
export async function categoriseIncoming(
  env: AppBindings,
  orgId: string,
  id: string,
  options: {
    log?: Logger;
    now?: number;
    /** No retry follows this call: a model failure settles the spam question
     * as unanswered, so filters apply before the error is rethrown. */
    finalAttempt?: boolean;
  } = {},
): Promise<{
  outcome: CategoriseOutcome;
  spam: boolean;
  filtered: boolean;
  /** Endpoint calls this run queued (ADR 0251), for the caller to start. */
  callIds: string[];
}> {
  assertLiveService(env);
  const db = createDb(env.DB),
    now = options.now ?? Date.now(),
    log = options.log ?? createLogger({ env: env.APP_ENV });
  const message = await ownedMail(db, orgId, id);
  // A filter acted on an earlier run of this job (ADR 0233).
  let filtered = message.filterId !== null;
  const callIds: string[] = [];
  const done = (outcome: CategoriseOutcome, spam = false) => {
    log.info("mail.categorised", { mailId: id, outcome, dmarc: message.senderDmarc, filtered });
    return { outcome, spam, filtered, callIds };
  };
  if (message.source !== "inbound" || message.originFolder !== "inbox")
    return { outcome: "skipped_not_incoming", spam: false, filtered, callIds };
  // Filters act only after the spam question is settled, so a filtered copy
  // is finished: a repeated job must not ask the model again and overwrite
  // what the filter chose.
  // A person who filed the message before this job read it has decided: the
  // model must not replace their category, and no filter follows.
  if (
    message.classificationModel !== null ||
    message.spamSource === "automatic" ||
    filtered ||
    manuallyFiled(message)
  )
    return {
      outcome: "already_classified",
      spam: message.spamVerdict === "spam",
      filtered,
      callIds,
    };
  let operatorRole: boolean;
  try {
    operatorRole = operatorRoleTarget(env, message.to) !== undefined;
  } catch {
    operatorRole = true;
  }
  // Operator abuse@/postmaster@/support@ mail carries spam samples by design and
  // stays visible. It is third-party mail, so no rule and no model touch it,
  // whatever the workspace AI setting (ADR 0156).
  if (operatorRole) return done("skipped_operator_role");
  const filter =
    message.folder === "inbox" &&
    message.deliveryState === "idle" &&
    message.spamVerdict === "unknown" &&
    message.spamSource === "none";
  const quarantine = () => automaticSpamStatements(db, orgId, id, now);
  const sender = senderKey(message.from);
  const receivedAt = Date.parse(message.receivedAt);
  // The sender rule and the flood count are independent reads: one round trip.
  const flood = db.select({ count: sql<number>`count(*)` }).from(
    db
      .select({ id: mail.id })
      .from(mail)
      .where(
        and(
          eq(mail.organizationId, orgId),
          eq(mail.from, message.from),
          gt(mail.receivedAt, new Date(receivedAt - SENDER_FLOOD_WINDOW_MS).toISOString()),
          lte(mail.receivedAt, message.receivedAt),
          ne(mail.id, id),
        ),
      )
      .limit(SENDER_FLOOD_LIMIT)
      .as("recent"),
  );
  // The sender rule, the flood count and the workspace's filters are
  // independent reads: one round trip, however many filters there are.
  const [filterRows, attachments] = arrivalFilterReads(db, message);
  const [[recent], filters, attached, [rule]] =
    sender && message.senderDmarc === "pass"
      ? await db.batch([
          flood,
          filterRows,
          attachments,
          db
            .select({ verdict: mailSenderRule.verdict })
            .from(mailSenderRule)
            .where(and(eq(mailSenderRule.organizationId, orgId), eq(mailSenderRule.sender, sender)))
            .limit(1),
        ])
      : [...(await db.batch([flood, filterRows, attachments])), [] as { verdict: string }[]];
  // Filters act once, only on a copy the spam steps left alone and nobody
  // filed by hand. A filter that cannot be read or applied is logged by its ID
  // and skipped; it never stops spam handling or arrival.
  let plan: ReturnType<typeof arrivalFilterPlan> = null;
  try {
    plan = arrivalFilterPlan(filters, message, attached.length > 0, (filterId) =>
      log.error("mail.filter_invalid", { filterId }),
    );
  } catch (error) {
    log.error("mail.filter_failed", { mailId: id, ...errorSummary(error) });
  }
  const applyFilters = async (current: typeof message) => {
    if (!plan || filtered || manuallyFiled(current)) return current;
    const applied = await applyArrivalFilters(db, orgId, current, plan, now).catch(
      (error: unknown) => {
        log.warn("mail.filter_failed", { mailId: id, ...errorSummary(error) });
        return null;
      },
    );
    filtered = applied !== null;
    if (applied) callIds.push(...applied.callIds);
    return applied?.row ?? current;
  };
  if (filter && rule?.verdict === "block") {
    const [moved] = await db.batch(quarantine());
    return done("spam_sender_blocked", moved.meta.changes > 0);
  }
  if ((recent?.count ?? 0) >= SENDER_FLOOD_LIMIT) {
    // An unauthenticated flood is spam; an authenticated one only skips the model.
    if (filter && message.senderDmarc !== "pass" && rule?.verdict !== "allow") {
      const [moved] = await db.batch(quarantine());
      return done("spam_flood", moved.meta.changes > 0);
    }
    await applyFilters(message);
    return done("skipped_flood");
  }
  if (!env.AI) {
    await applyFilters(message);
    return filtered
      ? done("skipped_unavailable")
      : { outcome: "skipped_unavailable", spam: false, filtered, callIds };
  }
  // A workspace that turned AI off sends nothing to the model (ADR 0176); the
  // admission statement checks the setting, and only a refusal reads it again.
  if (!(await admitClassification(env, orgId, now))) {
    await applyFilters(message);
    return done((await mailAiEnabled(env.DB, orgId)) ? "skipped_budget" : "skipped_ai_off");
  }
  const askSpam = filter && rule?.verdict !== "allow";
  try {
    // The model reads text only: it cannot tell a real invoice or payment notice from
    // a fake one. For an authenticated sender its answer alone never files the copy
    // (ADR 0225); the question is still asked so the category answer is unchanged.
    const threshold = message.senderDmarc === "pass" ? Number.POSITIVE_INFINITY : SPAM_THRESHOLD;
    const row = await classifyMessage(db, env, orgId, id, "clef-flash", {
      admitted: { message },
      suggestNew: true,
      ...(askSpam ? { spam: { threshold, quarantine } } : {}),
    });
    const spam = row.spamSource === "automatic" && row.spamVerdict === "spam";
    if (spam) return done("spam_model", true);
    // A filter's category replaces the model's pick; its other actions add to it.
    await applyFilters(row);
    return done("classified");
  } catch (error) {
    log.warn("mail.classification_failed", { mailId: id, ...errorSummary(error) });
    await refundClassification(env, orgId, now).catch(() => {});
    // A retry may still answer the spam question, and a filter must not get
    // ahead of it. Only when no retry follows do the filters apply here.
    if (options.finalAttempt) await applyFilters(message);
    throw error;
  }
}
