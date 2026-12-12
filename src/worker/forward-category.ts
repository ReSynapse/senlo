import { forwardDetailsOutcome, detailsSourceLoader } from "./forward-details.ts";
import { and, asc, eq, lte, sql } from "drizzle-orm";
import { categoryForwardOutcome } from "../core/mail-forwarding.ts";
import { createDb } from "./db/client.ts";
import { forwardDelivery, forwardRule, mail } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { categoriseIncoming } from "./mail-spam-filter.ts";
import { mailAiEnabled } from "./mail-ai.ts";
import { OutboundError, outboundDeadline, OUTBOUND_TIMEOUT_MS } from "./outbound.ts";
import { createLogger } from "./observability/log.ts";
import { notifyNewMail } from "./push.ts";
import { processForwardDeliveries } from "./forward-delivery.ts";
import { CATEGORY_FORWARD_GRACE_MS } from "./forward-enqueue.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { forwardInvoiceOutcome, prepareForwardDeliveryAuthority } from "./forward-authority.ts";
import { processMailExtractions } from "./mail-extraction-jobs.ts";

const MAX_CLASSIFY_ATTEMPTS = 3;

/** Resolves arrival-selected copies from their stored category and invoice evidence.
 * A confident answer for a rule's category releases the copy into the journal,
 * held for administrator review like every unverified-sender copy (ADR 0105);
 * a different category removes it like any other non-matching rule.
 * Every condition belongs to the same matched rule. Missing, manual,
 * low-confidence or stale evidence and changed rules never forward. */
export async function evaluateCategoryForwarding(
  env: AppBindings,
  orgId: string,
  mailId: string,
  now = Date.now(),
) {
  assertLiveService(env);
  const db = createDb(env.DB);
  // Without AI a pending classification can never arrive: hold the copy now.
  const ai = Boolean(env.AI) && (await mailAiEnabled(env.DB, orgId));
  const rows = await db
    .select()
    .from(forwardDelivery)
    .where(
      and(
        eq(forwardDelivery.organizationId, orgId),
        eq(forwardDelivery.mailId, mailId),
        eq(forwardDelivery.state, "classifying"),
      ),
    );
  const released: string[] = [];
  if (!rows.length) return { released };
  const [message] = await db
    .select()
    .from(mail)
    .where(and(eq(mail.id, mailId), eq(mail.organizationId, orgId)))
    .limit(1);
  for (const row of rows) {
    const guard = and(
      eq(forwardDelivery.id, row.id),
      eq(forwardDelivery.organizationId, orgId),
      eq(forwardDelivery.state, "classifying"),
      eq(forwardDelivery.revision, row.revision),
    );
    const finish = (reason: string) =>
      db
        .update(forwardDelivery)
        .set({ state: "cancelled", reason, revision: row.revision + 1, updatedAt: now })
        .where(guard);
    const rules = row.matchingRules.length
      ? await db
          .select()
          .from(forwardRule)
          .where(
            and(
              eq(forwardRule.organizationId, orgId),
              eq(forwardRule.enabled, true),
              row.mailboxId ? eq(forwardRule.mailboxId, row.mailboxId) : sql`0`,
              row.destinationId ? eq(forwardRule.destinationId, row.destinationId) : sql`0`,
              sql`${forwardRule.id} IN (SELECT value FROM json_each(${JSON.stringify(row.matchingRules.map((rule) => rule.id))}))`,
            ),
          )
      : [];
    const current = rules.filter((rule) =>
      row.matchingRules.some(
        (snapshot) => snapshot.id === rule.id && snapshot.revision === rule.revision,
      ),
    );
    if (!message || !current.length) {
      await finish("rule_changed");
      continue;
    }
    const loadDetails = detailsSourceLoader(db, message);
    const outcomes = await Promise.all(
      current.map(async (rule) => {
        const selected = row.matchingRules.find(
          (item) => item.id === rule.id && item.revision === rule.revision,
        )!;
        const category = categoryForwardOutcome(rule.categoryId, message),
          invoice = await forwardInvoiceOutcome(db, message, rule, selected),
          details = await forwardDetailsOutcome(db, message, rule, selected, loadDetails);
        const result =
          category.outcome === "no_match" ||
          invoice.outcome === "no_match" ||
          details.outcome === "no_match"
            ? { outcome: "no_match" as const }
            : category.outcome === "match" &&
                invoice.outcome === "match" &&
                details.outcome === "match"
              ? { outcome: "match" as const }
              : {
                  outcome: "unknown" as const,
                  reason:
                    category.outcome === "unknown" && category.reason !== "classification_pending"
                      ? category.reason
                      : invoice.outcome === "unknown" && invoice.reason !== "extraction_pending"
                        ? invoice.reason
                        : details.outcome === "unknown" && details.reason !== "extraction_pending"
                          ? details.reason
                          : category.outcome === "unknown"
                            ? category.reason
                            : "extraction_pending",
                };
        const snapshot =
          invoice.outcome === "match" && invoice.extractionId
            ? {
                ...selected,
                extractionId: invoice.extractionId,
                extractionRevision: invoice.extractionRevision,
              }
            : selected;
        return {
          rule,
          snapshot:
            details.outcome === "match" && "detailsExtractionId" in details
              ? {
                  ...snapshot,
                  detailsExtractionId: details.detailsExtractionId,
                  detailsExtractionRevision: details.detailsExtractionRevision,
                }
              : snapshot,
          result,
        };
      }),
    );
    const matched = outcomes.filter((item) => item.result.outcome === "match");
    if (matched.length) {
      const matchingRules = matched.map((item) => item.snapshot);
      const authority = await prepareForwardDeliveryAuthority(
        env,
        { ...row, matchingRules },
        row.matchingRules,
      );
      const [moved] = await db
        .update(forwardDelivery)
        .set({
          // A matched category still has no trusted sender verdict (ADR 0105).
          state: "held",
          reason: matched.some(({ rule }) => rule.invoiceCondition !== null)
            ? "invoice_review_required"
            : matched.some(({ rule }) => !!rule.conditions.details)
              ? "facts_review_required"
              : "sender_unverified",
          matchingRules,
          nextAttemptAt: now,
          revision: row.revision + 1,
          updatedAt: now,
        })
        .where(and(guard, authority))
        .returning({ id: forwardDelivery.id });
      if (moved) released.push(moved.id);
      else await finish("authority_changed");
      continue;
    }
    if (outcomes.every((item) => item.result.outcome === "no_match")) {
      if (current.some((rule) => rule.invoiceCondition !== null || !!rule.conditions.details))
        await finish("invoice_no_match");
      else await db.delete(forwardDelivery).where(guard);
      continue;
    }
    const waiting = outcomes.filter(
      (item) =>
        item.result.outcome === "unknown" &&
        (item.result.reason === "extraction_pending" ||
          (item.result.reason === "classification_pending" &&
            ai &&
            row.classificationAttempts + 1 < MAX_CLASSIFY_ATTEMPTS)),
    );
    const unknown = outcomes.find((item) => item.result.outcome === "unknown")!.result;
    const reason =
      "reason" in unknown ? (unknown.reason ?? "classification_pending") : "classification_pending";
    if (!waiting.length) {
      await finish(reason === "classification_pending" ? "classification_unavailable" : reason);
      continue;
    }
    await db
      .update(forwardDelivery)
      .set({
        classificationAttempts:
          row.classificationAttempts +
          (waiting.some(
            (item) =>
              item.result.outcome === "unknown" && item.result.reason === "classification_pending",
          )
            ? 1
            : 0),
        matchingRules: waiting.map((item) => item.snapshot),
        nextAttemptAt: now + CATEGORY_FORWARD_GRACE_MS,
        revision: row.revision + 1,
        updatedAt: now,
      })
      .where(guard);
  }
  return { released };
}

/** Minute recovery for durable extraction and arrival-time category/fact copies. */
export async function recoverCategoryForwarding(
  env: AppBindings,
  options: { limit?: number; now?: number; dispatch?: boolean } = {},
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    now = options.now ?? Date.now();
  await processMailExtractions(env, { limit: options.limit ?? 5 });
  const due = await db
    .select({ organizationId: forwardDelivery.organizationId, mailId: forwardDelivery.mailId })
    .from(forwardDelivery)
    .where(and(eq(forwardDelivery.state, "classifying"), lte(forwardDelivery.nextAttemptAt, now)))
    .orderBy(asc(forwardDelivery.nextAttemptAt), asc(forwardDelivery.id))
    .limit(Math.min(5, Math.max(1, Math.floor(options.limit ?? 5))));
  const released: string[] = [];
  const seen = new Set<string>();
  for (const { organizationId, mailId } of due) {
    if (!mailId || seen.has(mailId)) continue;
    seen.add(mailId);
    const [message] = await db
      .select({ categoryId: mail.categoryId, classificationModel: mail.classificationModel })
      .from(mail)
      .where(and(eq(mail.id, mailId), eq(mail.organizationId, organizationId)))
      .limit(1);
    const candidates = await db
      .select({ rules: forwardDelivery.matchingRules })
      .from(forwardDelivery)
      .where(
        and(
          eq(forwardDelivery.organizationId, organizationId),
          eq(forwardDelivery.mailId, mailId),
          eq(forwardDelivery.state, "classifying"),
        ),
      );
    const selected = candidates.flatMap((item) => item.rules);
    const needsCategory = selected.length
      ? await db
          .select({ id: forwardRule.id })
          .from(forwardRule)
          .where(
            and(
              eq(forwardRule.organizationId, organizationId),
              eq(forwardRule.enabled, true),
              sql`${forwardRule.categoryId} IS NOT NULL`,
              sql`EXISTS (SELECT 1 FROM json_each(${JSON.stringify(selected)}) selected
        WHERE json_extract(selected.value,'$.id') = ${forwardRule.id}
          AND json_extract(selected.value,'$.revision') = ${forwardRule.revision})`,
            ),
          )
          .limit(1)
      : [];
    if (
      needsCategory.length &&
      env.AI &&
      (await mailAiEnabled(env.DB, organizationId)) &&
      message &&
      message.categoryId === null &&
      message.classificationModel === null
    ) {
      let categorised: Awaited<ReturnType<typeof categoriseIncoming>> | null;
      try {
        // The model binding accepts no abort signal. The deadline keeps one hung
        // call from holding the minute cron until the runtime reports Unknown error.
        categorised = await outboundDeadline(
          "mail.category_forwarding",
          "workers-ai",
          categoriseIncoming(env, organizationId, mailId),
          OUTBOUND_TIMEOUT_MS,
        );
      } catch (error) {
        if (error instanceof OutboundError) throw error;
        categorised = null;
      }
      // The queue job would have announced it; when this sweep classifies it
      // first, that job finds the message settled and stays quiet (ADR 0223).
      // Only a classification, which this sweep never repeats, announces here.
      if (categorised?.outcome === "classified")
        await notifyNewMail(env, organizationId, mailId, createLogger({ env: env.APP_ENV }));
    }
    released.push(...(await evaluateCategoryForwarding(env, organizationId, mailId, now)).released);
  }
  if (released.length && options.dispatch !== false)
    await processForwardDeliveries(env, { deliveryIds: released.slice(0, 20), limit: 5 });
  return { evaluated: seen.size, released };
}
