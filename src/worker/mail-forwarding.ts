import { and, asc, eq, gt, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import * as c from "../core/contracts/mail-forwarding.ts";
import {
  categoryForwardOutcome,
  matchesForwardConditions,
  type ForwardMatchFields,
} from "../core/mail-forwarding.ts";
import { createDb, type Database } from "./db/client.ts";
import {
  category,
  forwardDestination,
  forwardRule,
  forwardDelivery,
  domainClaim,
  mailbox,
  mail,
} from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import type { EmailSender } from "./email/index.ts";
import { resolveMailRecipient } from "./mail-routing.ts";
import { forwardDetailsOutcome } from "./forward-details.ts";
import { assertLiveService } from "./recovery-mode.ts";
import {
  erasureEntry,
  flushAfterCommit,
  journalInsert,
  type JournalBindings,
} from "./erasure-journal.ts";
import { forwardInvoiceOutcome } from "./forward-authority.ts";
import { SENDING_STOPPED, sendingStopped } from "./operator-restrictions.ts";
import { publicMailDomain } from "./public-mail.ts";

type Destination = typeof forwardDestination.$inferSelect;
type Rule = typeof forwardRule.$inferSelect;
type Delivery = typeof forwardDelivery.$inferSelect;
const conflict = () =>
  new HTTPException(409, { message: "Forwarding changed. Refresh before trying again." });
const tokenInvalid = () =>
  new HTTPException(400, {
    message:
      "This confirmation link is invalid or expired. Ask the workspace owner for a new link.",
  });
const DAY_MS = 24 * 60 * 60 * 1000;
/** Confirmation mail leaves the workspace, so the operator sending stop applies (ADR 0154). */
async function assertSendingAllowed(env: AppBindings, orgId: string) {
  if (await sendingStopped(env.DB, orgId))
    throw new HTTPException(403, { message: SENDING_STOPPED });
}
/** Confirmation emails go to addresses nobody here controls yet. Bound them per
 * address and per workspace over any 24-hour window, on top of the IP limiter. */
export const DESTINATION_CONFIRMATIONS_PER_DAY = 3;
export const WORKSPACE_CONFIRMATIONS_PER_DAY = 20;
const destinationLimited = () =>
  new HTTPException(429, {
    message: `This address already received ${DESTINATION_CONFIRMATIONS_PER_DAY} confirmation emails in the last 24 hours. Use the newest link or try again tomorrow.`,
  });
const workspaceLimited = () =>
  new HTTPException(429, {
    message: `This workspace sent ${WORKSPACE_CONFIRMATIONS_PER_DAY} forwarding confirmation emails in the last 24 hours. Try again tomorrow.`,
  });
/** Confirmation sends by this workspace since `since`; evaluated inside the
 * same write that records a new send, so concurrent requests cannot both pass. */
const WORKSPACE_SENDS = `(SELECT count(*) FROM forward_destination d, json_each(d.challenge_sends) s
  WHERE d.organization_id = ? AND s.value > ?)`;
async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
function challengeToken() {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
export async function ownedForwardDestination(
  db: Database,
  orgId: string,
  id: string,
): Promise<Destination> {
  const [row] = await db
    .select()
    .from(forwardDestination)
    .where(and(eq(forwardDestination.organizationId, orgId), eq(forwardDestination.id, id)))
    .limit(1);
  if (!row) throw new HTTPException(404, { message: "Forwarding destination not found." });
  return row;
}
export async function ownedForwardRule(db: Database, orgId: string, id: string): Promise<Rule> {
  const [row] = await db
    .select()
    .from(forwardRule)
    .where(and(eq(forwardRule.organizationId, orgId), eq(forwardRule.id, id)))
    .limit(1);
  if (!row) throw new HTTPException(404, { message: "Forwarding rule not found." });
  return row;
}
async function ownedBox(db: Database, orgId: string, id: string) {
  const [row] = await db
    .select()
    .from(mailbox)
    .where(and(eq(mailbox.organizationId, orgId), eq(mailbox.id, id)))
    .limit(1);
  if (!row) throw new HTTPException(404, { message: "Mailbox not found." });
  return row;
}
type ManagedDomains = string | readonly (string | undefined)[] | undefined;
/** Both platform domains (the operator's MAIL_DOMAIN and the public signup
 * domain, with their subdomains) are never external forwarding destinations. */
export function platformForwardDomains(env: AppBindings): (string | undefined)[] {
  return [env.MAIL_DOMAIN, publicMailDomain(env)];
}
export async function isInternalForwardDestination(
  db: Database,
  address: string,
  managedDomains?: ManagedDomains,
) {
  const normalized = address.trim().toLowerCase(),
    host = normalized.slice(normalized.lastIndexOf("@") + 1);
  const managed = (typeof managedDomains === "string" ? [managedDomains] : (managedDomains ?? []))
    .filter((name): name is string => Boolean(name))
    .map((name) => name.toLowerCase());
  if (managed.some((name) => host === name || host.endsWith(`.${name}`))) return true;
  const [box] = await db
    .select({ id: mailbox.id })
    .from(mailbox)
    .where(eq(mailbox.address, normalized))
    .limit(1);
  const [claim] = await db
    .select({ name: domainClaim.name })
    .from(domainClaim)
    .where(eq(domainClaim.name, host))
    .limit(1);
  return Boolean(box || claim);
}
async function external(db: Database, address: string, managedDomains?: ManagedDomains) {
  if (await isInternalForwardDestination(db, address, managedDomains))
    throw new HTTPException(422, {
      message: "Use an external forwarding destination outside this mail service.",
    });
}
async function sendChallenge(
  db: Database,
  destination: Destination,
  token: string,
  env: AppBindings,
  sender: EmailSender,
) {
  assertLiveService(env);
  const url = new URL("/forwarding/confirm", env.APP_URL);
  url.searchParams.set("token", token);
  try {
    assertLiveService(env);
    await sender.send({
      to: destination.address,
      subject: "Confirm email forwarding",
      text: `A workspace owner requested email forwarding to this address. Open this link and explicitly confirm only if you want to receive forwarded messages:\n${url.toString()}\nThis link expires in 24 hours. No forwarding starts until confirmation and an enabled rule.`,
      html: `<p>A workspace owner requested forwarding to this address.</p><p>Confirm only if you want to receive these messages.</p><p><a href="${url.toString().replaceAll("&", "&amp;")}">Review forwarding request</a></p><p>This link expires in 24 hours.</p>`,
      template: "forward-destination-verification",
    });
  } catch {
    assertLiveService(env);
    await db
      .update(forwardDestination)
      .set({ verificationError: "delivery_failed" })
      .where(
        and(
          eq(forwardDestination.id, destination.id),
          eq(forwardDestination.organizationId, destination.organizationId),
          eq(forwardDestination.revision, destination.revision),
          eq(forwardDestination.tokenHash, destination.tokenHash!),
        ),
      );
  }
  assertLiveService(env);
  return ownedForwardDestination(db, destination.organizationId, destination.id);
}
async function workspaceAtLimit(env: AppBindings, orgId: string, now: number) {
  const row = await env.DB.prepare(`SELECT ${WORKSPACE_SENDS} AS sends`)
    .bind(orgId, now - DAY_MS)
    .first<{ sends: number }>();
  return (row?.sends ?? 0) >= WORKSPACE_CONFIRMATIONS_PER_DAY;
}
export async function createForwardDestination(
  env: AppBindings,
  orgId: string,
  input: z.output<typeof c.forwardDestinationInput>,
  sender: EmailSender,
) {
  assertLiveService(env);
  const db = createDb(env.DB);
  const [existing] = await db
    .select()
    .from(forwardDestination)
    .where(and(eq(forwardDestination.id, input.id), eq(forwardDestination.organizationId, orgId)))
    .limit(1);
  if (existing) {
    if (existing.address !== input.address) throw conflict();
    return existing;
  }
  await external(db, input.address, platformForwardDomains(env));
  await assertSendingAllowed(env, orgId);
  const token = challengeToken(),
    tokenHash = await digest(token),
    now = Date.now();
  const inserted =
    await env.DB.prepare(`INSERT INTO forward_destination (id, organization_id, address, state, revision, token_hash, expires_at, sent_at, challenge_sends, created_at)
    SELECT ?, ?, ?, 'pending', 0, ?, ?, ?, json_array(?), ? WHERE (SELECT count(*) FROM forward_destination WHERE organization_id = ?) < ?
    AND ${WORKSPACE_SENDS} < ?
    ON CONFLICT DO NOTHING RETURNING id`)
      .bind(
        input.id,
        orgId,
        input.address,
        tokenHash,
        now + DAY_MS,
        now,
        now,
        now,
        orgId,
        c.MAX_FORWARD_DESTINATIONS,
        orgId,
        now - DAY_MS,
        WORKSPACE_CONFIRMATIONS_PER_DAY,
      )
      .all<{ id: string }>();
  if (!inserted.results.length) {
    const [raced] = await db
      .select()
      .from(forwardDestination)
      .where(and(eq(forwardDestination.id, input.id), eq(forwardDestination.organizationId, orgId)))
      .limit(1);
    if (raced?.address === input.address) return raced;
    const [configured] = await db
      .select({ count: sql<number>`count(*)` })
      .from(forwardDestination)
      .where(eq(forwardDestination.organizationId, orgId));
    if (
      (configured?.count ?? 0) < c.MAX_FORWARD_DESTINATIONS &&
      (await workspaceAtLimit(env, orgId, now))
    )
      throw workspaceLimited();
    throw new HTTPException(409, {
      message: `This workspace supports ${c.MAX_FORWARD_DESTINATIONS} forwarding destinations, each with a unique address. Refresh its destinations.`,
    });
  }
  return sendChallenge(db, await ownedForwardDestination(db, orgId, input.id), token, env, sender);
}
export async function resendForwardDestination(
  env: AppBindings,
  orgId: string,
  id: string,
  revision: number,
  sender: EmailSender,
) {
  assertLiveService(env);
  const db = createDb(env.DB),
    old = await ownedForwardDestination(db, orgId, id),
    now = Date.now();
  if (old.revision !== revision || old.state === "verified") throw conflict();
  await assertSendingAllowed(env, orgId);
  if (now - old.sentAt < 60_000)
    throw new HTTPException(429, {
      message: "Wait at least 60 seconds before requesting another confirmation.",
    });
  // The revision guard below makes this read exact for this address.
  const recent = old.challengeSends.filter((sentAt) => sentAt > now - DAY_MS);
  if (recent.length >= DESTINATION_CONFIRMATIONS_PER_DAY) throw destinationLimited();
  await external(db, old.address, platformForwardDomains(env));
  const token = challengeToken(),
    tokenHash = await digest(token);
  // A disabled destination is re-enabled only by this explicit request, which
  // counts against the same per-address and per-workspace budgets.
  const [row] = await db
    .update(forwardDestination)
    .set({
      state: "pending",
      revision: revision + 1,
      tokenHash,
      sentAt: now,
      challengeSends: [...recent, now],
      expiresAt: now + DAY_MS,
      verifiedAt: null,
      verificationError: null,
    })
    .where(
      and(
        eq(forwardDestination.id, id),
        eq(forwardDestination.organizationId, orgId),
        eq(forwardDestination.revision, revision),
        sql`(SELECT count(*) FROM forward_destination d, json_each(d.challenge_sends) s
          WHERE d.organization_id = ${orgId} AND s.value > ${now - DAY_MS}) < ${WORKSPACE_CONFIRMATIONS_PER_DAY}`,
      ),
    )
    .returning();
  if (!row) {
    if (await workspaceAtLimit(env, orgId, now)) throw workspaceLimited();
    throw conflict();
  }
  return sendChallenge(db, row, token, env, sender);
}
/** Journalled (ADR 0217): a restore must not send mail to it again. */
export async function disableForwardDestination(
  db: Database,
  orgId: string,
  id: string,
  revision: number,
  journalEnv?: JournalBindings,
) {
  await ownedForwardDestination(db, orgId, id);
  const journal = erasureEntry("forward_destination_disabled", {
    organizationId: orgId,
    subjects: [id],
  });
  const [, [row]] = await db.batch([
    journalInsert(
      db,
      journal,
      sql`EXISTS (SELECT 1 FROM forward_destination WHERE id=${id} AND organization_id=${orgId} AND revision=${revision})`,
    ),
    db
      .update(forwardDestination)
      .set({ state: "disabled", revision: revision + 1, tokenHash: null, expiresAt: 0 })
      .where(
        and(
          eq(forwardDestination.id, id),
          eq(forwardDestination.organizationId, orgId),
          eq(forwardDestination.revision, revision),
        ),
      )
      .returning(),
  ]);
  if (!row) throw conflict();
  if (journalEnv) await flushAfterCommit(journalEnv, [journal]);
  return row;
}
export async function confirmForwardDestination(env: AppBindings, token: string) {
  assertLiveService(env);
  const db = createDb(env.DB),
    tokenHash = await digest(token),
    now = Date.now();
  const [old] = await db
    .select()
    .from(forwardDestination)
    .where(
      and(
        eq(forwardDestination.tokenHash, tokenHash),
        eq(forwardDestination.state, "pending"),
        gt(forwardDestination.expiresAt, now),
      ),
    )
    .limit(1);
  if (!old || (await isInternalForwardDestination(db, old.address, platformForwardDomains(env))))
    throw tokenInvalid();
  const [row] = await db
    .update(forwardDestination)
    .set({
      state: "verified",
      revision: old.revision + 1,
      tokenHash: null,
      expiresAt: 0,
      verifiedAt: now,
      verificationError: null,
    })
    .where(
      and(
        eq(forwardDestination.id, old.id),
        eq(forwardDestination.tokenHash, tokenHash),
        eq(forwardDestination.state, "pending"),
        eq(forwardDestination.revision, old.revision),
        gt(forwardDestination.expiresAt, now),
      ),
    )
    .returning({ id: forwardDestination.id });
  if (!row) throw tokenInvalid();
  return { confirmed: true as const };
}
export async function listForwardDestinations(db: Database, orgId: string, cursor?: string) {
  if (cursor) await ownedForwardDestination(db, orgId, cursor);
  const rows = await db
    .select()
    .from(forwardDestination)
    .where(
      and(
        eq(forwardDestination.organizationId, orgId),
        cursor ? gt(forwardDestination.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(forwardDestination.id))
    .limit(51);
  return { destinations: rows.slice(0, 50), nextCursor: rows.length > 50 ? rows[49]!.id : null };
}
export async function listForwardRules(
  db: Database,
  orgId: string,
  cursor?: string,
  mailboxId?: string,
) {
  if (cursor) await ownedForwardRule(db, orgId, cursor);
  if (mailboxId) await ownedBox(db, orgId, mailboxId);
  const rows = await db
    .select()
    .from(forwardRule)
    .where(
      and(
        eq(forwardRule.organizationId, orgId),
        cursor ? gt(forwardRule.id, cursor) : undefined,
        mailboxId ? eq(forwardRule.mailboxId, mailboxId) : undefined,
      ),
    )
    .orderBy(asc(forwardRule.id))
    .limit(51);
  return { rules: rows.slice(0, 50), nextCursor: rows.length > 50 ? rows[49]!.id : null };
}
async function ruleAuthority(
  db: Database,
  orgId: string,
  input: { mailboxId: string; destinationId: string; enabled: boolean; categoryId: string | null },
  managedDomain?: ManagedDomains,
) {
  await ownedBox(db, orgId, input.mailboxId);
  if (
    input.categoryId &&
    !(
      await db
        .select({ id: category.id })
        .from(category)
        .where(and(eq(category.id, input.categoryId), eq(category.organizationId, orgId)))
        .limit(1)
    ).length
  )
    throw new HTTPException(404, { message: "Category not found." });
  const destination = await ownedForwardDestination(db, orgId, input.destinationId);
  if (input.enabled && destination.state !== "verified")
    throw new HTTPException(409, {
      message: "Confirm the external destination before enabling a forwarding rule.",
    });
  if (input.enabled) await external(db, destination.address, managedDomain);
}
export async function createForwardRule(
  env: AppBindings,
  orgId: string,
  input: z.output<typeof c.forwardRuleInput>,
) {
  assertLiveService(env);
  const db = createDb(env.DB);
  const [existing] = await db
    .select()
    .from(forwardRule)
    .where(and(eq(forwardRule.id, input.id), eq(forwardRule.organizationId, orgId)))
    .limit(1);
  if (existing) {
    if (JSON.stringify(c.forwardRuleInput.parse(existing)) !== JSON.stringify(input))
      throw conflict();
    return existing;
  }
  await ruleAuthority(db, orgId, input, platformForwardDomains(env));
  const result =
    await env.DB.prepare(`INSERT INTO forward_rule (id, organization_id, mailbox_id, destination_id, name, enabled, revision, conditions, category_id, invoice_condition, created_at)
    SELECT ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ? WHERE (SELECT count(*) FROM forward_rule WHERE organization_id = ?) < ?
    AND EXISTS(SELECT 1 FROM mailbox WHERE id = ? AND organization_id = ?)
    AND (? IS NULL OR EXISTS(SELECT 1 FROM mail_category WHERE id = ? AND organization_id = ?))
    AND EXISTS(SELECT 1 FROM forward_destination WHERE id = ? AND organization_id = ? AND (? = 0 OR state = 'verified'))
    ON CONFLICT DO NOTHING RETURNING id`)
      .bind(
        input.id,
        orgId,
        input.mailboxId,
        input.destinationId,
        input.name,
        input.enabled ? 1 : 0,
        JSON.stringify(input.conditions),
        input.categoryId,
        input.invoiceCondition === null ? null : JSON.stringify(input.invoiceCondition),
        Date.now(),
        orgId,
        c.MAX_FORWARD_RULES,
        input.mailboxId,
        orgId,
        input.categoryId,
        input.categoryId,
        orgId,
        input.destinationId,
        orgId,
        input.enabled ? 1 : 0,
      )
      .all<{ id: string }>();
  if (!result.results.length) {
    const [raced] = await db
      .select()
      .from(forwardRule)
      .where(and(eq(forwardRule.id, input.id), eq(forwardRule.organizationId, orgId)))
      .limit(1);
    if (raced && JSON.stringify(c.forwardRuleInput.parse(raced)) === JSON.stringify(input))
      return raced;
    throw new HTTPException(409, {
      message: `This workspace supports at most ${c.MAX_FORWARD_RULES} forwarding rules. Refresh before saving.`,
    });
  }
  return ownedForwardRule(db, orgId, input.id);
}
export async function updateForwardRule(
  db: Database,
  orgId: string,
  id: string,
  input: z.output<typeof c.forwardRuleEditInput>,
  managedDomain?: ManagedDomains,
) {
  const saved = await ownedForwardRule(db, orgId, id);
  const { revision, ...edits } = input,
    changes = {
      ...edits,
      conditions: {
        ...edits.conditions,
        details:
          edits.conditions.details === undefined
            ? saved.conditions.details
            : edits.conditions.details,
      },
      categoryId: edits.categoryId === undefined ? saved.categoryId : edits.categoryId,
      invoiceCondition:
        edits.invoiceCondition === undefined ? saved.invoiceCondition : edits.invoiceCondition,
    };
  await ruleAuthority(db, orgId, changes, managedDomain);
  const [row] = await db
    .update(forwardRule)
    .set({ ...changes, revision: revision + 1 })
    .where(
      and(
        eq(forwardRule.id, id),
        eq(forwardRule.organizationId, orgId),
        eq(forwardRule.revision, revision),
        sql`EXISTS(SELECT 1 FROM ${forwardDestination} WHERE ${forwardDestination.id} = ${input.destinationId} AND ${forwardDestination.organizationId} = ${orgId} AND (${input.enabled ? 1 : 0} = 0 OR ${forwardDestination.state} = 'verified'))`,
        changes.categoryId
          ? sql`EXISTS(SELECT 1 FROM ${category} WHERE ${category.id} = ${changes.categoryId} AND ${category.organizationId} = ${orgId})`
          : undefined,
      ),
    )
    .returning();
  if (!row) throw conflict();
  return row;
}
/** Journalled (ADR 0217): a restore must not forward with it again. */
export async function removeForwardRule(
  db: Database,
  orgId: string,
  id: string,
  revision: number,
  journalEnv?: JournalBindings,
) {
  await ownedForwardRule(db, orgId, id);
  const journal = erasureEntry("forward_rule_removed", { organizationId: orgId, subjects: [id] });
  const [, [row]] = await db.batch([
    journalInsert(
      db,
      journal,
      sql`EXISTS (SELECT 1 FROM forward_rule WHERE id=${id} AND organization_id=${orgId} AND revision=${revision})`,
    ),
    db
      .delete(forwardRule)
      .where(
        and(
          eq(forwardRule.id, id),
          eq(forwardRule.organizationId, orgId),
          eq(forwardRule.revision, revision),
        ),
      )
      .returning({ id: forwardRule.id }),
  ]);
  if (!row) throw conflict();
  if (journalEnv) await flushAfterCommit(journalEnv, [journal]);
  return { removed: true as const };
}
export async function listForwardDeliveries(
  db: Database,
  orgId: string,
  cursor?: string,
  mailboxId?: string,
) {
  if (cursor) {
    const [row] = await db
      .select({ id: forwardDelivery.id })
      .from(forwardDelivery)
      .where(and(eq(forwardDelivery.id, cursor), eq(forwardDelivery.organizationId, orgId)))
      .limit(1);
    if (!row) throw new HTTPException(404, { message: "Forwarding delivery not found." });
  }
  if (mailboxId) await ownedBox(db, orgId, mailboxId);
  const rows = await db
    .select()
    .from(forwardDelivery)
    .where(
      and(
        eq(forwardDelivery.organizationId, orgId),
        cursor ? gt(forwardDelivery.id, cursor) : undefined,
        mailboxId ? eq(forwardDelivery.mailboxId, mailboxId) : undefined,
      ),
    )
    .orderBy(asc(forwardDelivery.id))
    .limit(51);
  return { deliveries: rows.slice(0, 50), nextCursor: rows.length > 50 ? rows[49]!.id : null };
}
export async function matchingForwardDestinations(
  db: Database,
  orgId: string,
  mailboxId: string,
  fields: ForwardMatchFields,
) {
  await ownedBox(db, orgId, mailboxId);
  const rows = await db
    .select({ rule: forwardRule, destination: forwardDestination })
    .from(forwardRule)
    .innerJoin(
      forwardDestination,
      and(
        eq(forwardDestination.id, forwardRule.destinationId),
        eq(forwardDestination.organizationId, orgId),
        eq(forwardDestination.state, "verified"),
      ),
    )
    .where(
      and(
        eq(forwardRule.organizationId, orgId),
        eq(forwardRule.mailboxId, mailboxId),
        eq(forwardRule.enabled, true),
      ),
    )
    .orderBy(asc(forwardRule.id));
  const grouped = new Map<
    string,
    {
      destinationId: string;
      destinationRevision: number;
      address: string;
      matchingRules: {
        id: string;
        revision: number;
        extractionId?: string;
        extractionRevision?: number;
        detailsExtractionId?: string;
        detailsExtractionRevision?: number;
      }[];
      awaitingCategory: boolean;
      invoiceRuleIds: string[];
      detailsRuleIds: string[];
    }
  >();
  for (const { rule, destination } of rows) {
    if (!matchesForwardConditions(rule.conditions, fields)) continue;
    const snapshot = grouped.get(destination.id) ?? {
      destinationId: destination.id,
      destinationRevision: destination.revision,
      address: destination.address,
      matchingRules: [],
      awaitingCategory: true,
      invoiceRuleIds: [],
      detailsRuleIds: [],
    };
    // An unconditional match forwards now and carries only rules already
    // satisfied, so a pending category rule cannot later authorize the copy.
    const unconditional =
      rule.categoryId === null && rule.invoiceCondition === null && !rule.conditions.details;
    if (unconditional && snapshot.awaitingCategory) {
      snapshot.awaitingCategory = false;
      snapshot.matchingRules = [];
      snapshot.invoiceRuleIds = [];
      snapshot.detailsRuleIds = [];
    }
    if (unconditional || snapshot.awaitingCategory) {
      snapshot.matchingRules.push({ id: rule.id, revision: rule.revision });
      if (rule.invoiceCondition !== null) snapshot.invoiceRuleIds.push(rule.id);
      if (rule.conditions.details) snapshot.detailsRuleIds.push(rule.id);
    }
    grouped.set(destination.id, snapshot);
  }
  return [...grouped.values()];
}
export async function currentForwardDeliveryAuthority(
  db: Database,
  orgId: string,
  delivery: Delivery,
  managedDomain?: string,
) {
  if (
    delivery.organizationId !== orgId ||
    delivery.spamBlocked ||
    !delivery.mailId ||
    !delivery.mailboxId ||
    !delivery.destinationId ||
    !delivery.matchingRules.length
  )
    return false;
  const [source] = await db
    .select()
    .from(mail)
    .where(
      and(
        eq(mail.id, delivery.mailId),
        eq(mail.organizationId, orgId),
        eq(mail.mailboxId, delivery.mailboxId),
      ),
    )
    .limit(1);
  const [box] = await db
    .select({ id: mailbox.id })
    .from(mailbox)
    .where(and(eq(mailbox.id, delivery.mailboxId), eq(mailbox.organizationId, orgId)))
    .limit(1);
  const [destination] = await db
    .select()
    .from(forwardDestination)
    .where(
      and(
        eq(forwardDestination.id, delivery.destinationId),
        eq(forwardDestination.organizationId, orgId),
        eq(forwardDestination.state, "verified"),
        eq(forwardDestination.revision, delivery.destinationRevision),
        eq(forwardDestination.address, delivery.addressSnapshot),
      ),
    )
    .limit(1);
  if (
    !source ||
    source.source !== "inbound" ||
    source.spamVerdict === "spam" ||
    source.folder === "spam" ||
    !box ||
    !destination ||
    (await isInternalForwardDestination(db, destination.address, managedDomain))
  )
    return false;
  if ((await resolveMailRecipient(db, source.to, managedDomain))?.id !== delivery.mailboxId)
    return false;
  const rules = await db
    .select()
    .from(forwardRule)
    .where(
      and(
        eq(forwardRule.organizationId, orgId),
        eq(forwardRule.mailboxId, delivery.mailboxId),
        eq(forwardRule.destinationId, delivery.destinationId),
        eq(forwardRule.enabled, true),
        sql`${forwardRule.id} IN (SELECT value FROM json_each(${JSON.stringify(delivery.matchingRules.map((rule) => rule.id))}))`,
      ),
    );
  for (const rule of rules) {
    const selected = delivery.matchingRules.find(
      (snapshot) => snapshot.id === rule.id && snapshot.revision === rule.revision,
    );
    if (
      selected &&
      categoryForwardOutcome(rule.categoryId, source).outcome === "match" &&
      (await forwardInvoiceOutcome(db, source, rule, selected)).outcome === "match" &&
      (await forwardDetailsOutcome(db, source, rule, selected)).outcome === "match"
    )
      return true;
  }
  return false;
}
