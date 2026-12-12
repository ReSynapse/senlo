import { and, asc, eq, isNull, ne, or, sql, type AnyColumn } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import { endpointHost } from "../core/automation-endpoint.ts";
import * as c from "../core/contracts/mail-filters.ts";
import { mailFilterPlan, type MailFilterPlan } from "../core/mail-filters.ts";
import {
  assertEndpointUrl,
  newEndpointSecret,
  queueAutomationCalls,
  recentAutomationCalls,
  sealEndpointSecret,
} from "./automation-calls.ts";
import type { Database } from "./db/client.ts";
import { category, mail, mailAttachment, mailbox, mailFilter } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import {
  erasureEntry,
  flushAfterCommit,
  journalInsert,
  type JournalBindings,
} from "./erasure-journal.ts";

type Message = typeof mail.$inferSelect;
/** Every read selects `conditions` as stored text: a row whose JSON or shape
 * cannot be read must not fail the query, the list or arrival. */
const filterColumns = {
  id: mailFilter.id,
  organizationId: mailFilter.organizationId,
  mailboxId: mailFilter.mailboxId,
  name: mailFilter.name,
  enabled: mailFilter.enabled,
  position: mailFilter.position,
  revision: mailFilter.revision,
  conditions: sql<string>`${mailFilter.conditions}`,
  categoryId: mailFilter.categoryId,
  star: mailFilter.star,
  markRead: mailFilter.markRead,
  trash: mailFilter.trash,
  endpointUrl: mailFilter.endpointUrl,
  endpointSecretSet: sql<number>`${mailFilter.endpointSecret} IS NOT NULL`,
  endpointSecretGeneration: mailFilter.endpointSecretGeneration,
  createdAt: mailFilter.createdAt,
};
type Row = {
  [K in keyof typeof filterColumns]: K extends "conditions"
    ? string
    : K extends "endpointSecretSet"
      ? number
      : K extends keyof typeof mailFilter.$inferSelect
        ? (typeof mailFilter.$inferSelect)[K]
        : never;
};
const conflict = () =>
  new HTTPException(409, { message: "Filters changed. Refresh before trying again." });

/** Owners and admins change filters; the write itself rechecks the role, so a
 * concurrent demotion cannot save one (as the workspace AI switch does). */
const admin = (orgId: string, userId: string) =>
  sql`EXISTS(SELECT 1 FROM member m WHERE m.organization_id=${orgId} AND m.user_id=${userId}
    AND (instr(','||m.role||',',',owner,')>0 OR instr(','||m.role||',',',admin,')>0))`;

/** The saved conditions, or null when the stored text is not valid JSON of the
 * current shape. */
function savedConditions(text: string) {
  try {
    const parsed = c.mailFilterConditionsSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
const NO_CONDITIONS = c.mailFilterConditionsSchema.parse({});

/** The contract shape: actions are columns in D1 and one object on the wire.
 * Unreadable conditions show as none, so the filter matches nothing and can
 * still be edited or removed. */
export function filterView(
  saved: Row,
  calls: readonly c.AutomationCall[] = [],
  options: { redact?: boolean } = {},
): c.MailFilter {
  return {
    id: saved.id,
    revision: saved.revision,
    position: saved.position,
    createdAt: saved.createdAt,
    mailboxId: saved.mailboxId,
    name: saved.name,
    enabled: saved.enabled,
    conditions: savedConditions(saved.conditions) ?? NO_CONDITIONS,
    actions: {
      categoryId: saved.categoryId,
      star: saved.star,
      markRead: saved.markRead,
      trash: saved.trash,
      // Members who cannot manage automations see where it calls, not the
      // whole address: its path or query may carry a token.
      endpointUrl:
        saved.endpointUrl && options.redact
          ? `https://${endpointHost(saved.endpointUrl)}`
          : saved.endpointUrl,
    },
    calls: [...calls],
  };
}
const columns = (input: { actions: c.MailFilterActions }) => ({
  categoryId: input.actions.categoryId,
  archive: false,
  star: input.actions.star,
  markRead: input.actions.markRead,
  trash: input.actions.trash,
  endpointUrl: input.actions.endpointUrl,
});
/** Create retries compare what the client chose, not what the server added. */
const chosen = (saved: Row) => {
  const { id, mailboxId, name, enabled, conditions, actions } = filterView(saved);
  return JSON.stringify({ id, mailboxId, name, enabled, conditions, actions });
};

async function ownedFilter(db: Database, orgId: string, id: string) {
  const [row] = await db
    .select(filterColumns)
    .from(mailFilter)
    .where(and(eq(mailFilter.id, id), eq(mailFilter.organizationId, orgId)))
    .limit(1);
  if (!row) throw new HTTPException(404, { message: "Filter not found." });
  return row;
}

/** A filter may only name a mailbox and a category of its own workspace. */
async function assertTargets(
  db: Database,
  orgId: string,
  input: { mailboxId: string | null; actions: c.MailFilterActions },
) {
  const [boxes, categories] = await db.batch([
    db
      .select({ id: mailbox.id })
      .from(mailbox)
      .where(and(eq(mailbox.organizationId, orgId), eq(mailbox.id, input.mailboxId ?? "")))
      .limit(1),
    db
      .select({ id: category.id })
      .from(category)
      .where(
        and(eq(category.organizationId, orgId), eq(category.id, input.actions.categoryId ?? "")),
      )
      .limit(1),
  ]);
  if (input.mailboxId && !boxes.length)
    throw new HTTPException(404, { message: "Mailbox not found." });
  if (input.actions.categoryId && !categories.length)
    throw new HTTPException(404, { message: "Category not found." });
}
/** The same ownership, repeated inside the write so a deletion in between loses. */
const targetsExist = (
  orgId: string,
  input: { mailboxId: string | null; categoryId: string | null },
) =>
  sql`(${input.mailboxId} IS NULL OR EXISTS(SELECT 1 FROM mailbox WHERE id=${input.mailboxId} AND organization_id=${orgId}))
    AND (${input.categoryId} IS NULL OR EXISTS(SELECT 1 FROM mail_category WHERE id=${input.categoryId} AND organization_id=${orgId}))`;

/** The list, with each automation's newest endpoint calls. `redact` shows
 * members only the origin an automation calls. */
export async function listMailFilters(
  db: Database,
  orgId: string,
  options: { redact?: boolean } = {},
) {
  const [rows, calls] = await Promise.all([
    db
      .select(filterColumns)
      .from(mailFilter)
      .where(eq(mailFilter.organizationId, orgId))
      .orderBy(asc(mailFilter.position), asc(mailFilter.id))
      .limit(c.MAX_MAIL_FILTERS),
    recentAutomationCalls(db, orgId),
  ]);
  return rows.map((row) => filterView(row, calls.get(row.id), options));
}
async function savedView(db: Database, orgId: string, row: Row) {
  const calls = await recentAutomationCalls(db, orgId);
  return filterView(row, calls.get(row.id));
}

/** Idempotent by the client's ID: an exact retry returns the saved filter
 * (without its endpoint secret, which only the first write shows). */
export async function createMailFilter(
  env: AppBindings,
  db: Database,
  orgId: string,
  userId: string,
  input: z.output<typeof c.mailFilterInput>,
): Promise<{ filter: c.MailFilter; endpointSecret?: string }> {
  const same = JSON.stringify({
    id: input.id,
    mailboxId: input.mailboxId,
    name: input.name,
    enabled: input.enabled,
    conditions: input.conditions,
    actions: input.actions,
  });
  // The ID is global: a filter of another workspace under it is a conflict, never a read.
  const saved = async () =>
    (
      await db.select(filterColumns).from(mailFilter).where(eq(mailFilter.id, input.id)).limit(1)
    )[0];
  const existing = await saved();
  if (existing) {
    if (existing.organizationId !== orgId || chosen(existing) !== same) throw conflict();
    return { filter: await savedView(db, orgId, existing) };
  }
  await assertTargets(db, orgId, input);
  assertEndpointUrl(env, input.actions.endpointUrl);
  const values = columns(input);
  const secret = values.endpointUrl ? newEndpointSecret() : null;
  const sealed = secret ? await sealEndpointSecret(env, orgId, input.id, 0, secret) : null;
  const [created] = await db
    .insert(mailFilter)
    .select(
      sql`SELECT ${input.id}, ${orgId}, ${input.mailboxId}, ${input.name}, ${input.enabled ? 1 : 0},
        coalesce((SELECT max(position) FROM mail_filter WHERE organization_id=${orgId}), 0) + 1, 0,
        ${JSON.stringify(input.conditions)}, ${values.categoryId}, 0,
        ${values.star ? 1 : 0}, ${values.markRead ? 1 : 0}, ${values.trash ? 1 : 0}, ${userId}, ${Date.now()},
        ${values.endpointUrl}, ${sealed}, 0
        WHERE (SELECT count(*) FROM mail_filter WHERE organization_id=${orgId}) < ${c.MAX_MAIL_FILTERS}
        AND ${admin(orgId, userId)} AND ${targetsExist(orgId, { mailboxId: input.mailboxId, categoryId: values.categoryId })}`,
    )
    .onConflictDoNothing()
    .returning(filterColumns);
  if (created)
    return { filter: filterView(created), ...(secret ? { endpointSecret: secret } : {}) };
  const raced = await saved();
  if (raced && raced.organizationId === orgId && chosen(raced) === same)
    return { filter: await savedView(db, orgId, raced) };
  if (raced) throw conflict();
  const [{ count } = { count: 0 }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(mailFilter)
    .where(eq(mailFilter.organizationId, orgId));
  throw new HTTPException(409, {
    message:
      count >= c.MAX_MAIL_FILTERS
        ? `This workspace supports at most ${c.MAX_MAIL_FILTERS} automations. Remove one first.`
        : "Filters changed. Refresh before trying again.",
  });
}

/** An endpoint that gains or changes its address gets a new secret, shown once
 * in the reply, so a receiver that held the old one cannot sign for the new
 * address. Removing the address drops its secret; leaving `endpointUrl` out
 * keeps both. */
export async function updateMailFilter(
  env: AppBindings,
  db: Database,
  orgId: string,
  userId: string,
  id: string,
  input: z.output<typeof c.mailFilterEditInput>,
): Promise<{ filter: c.MailFilter; endpointSecret?: string }> {
  const current = await ownedFilter(db, orgId, id);
  const actions = {
    ...input.actions,
    endpointUrl:
      input.actions.endpointUrl === undefined ? current.endpointUrl : input.actions.endpointUrl,
  };
  await assertTargets(db, orgId, { mailboxId: input.mailboxId, actions });
  if (!c.hasFilterAction(actions))
    throw new HTTPException(422, { message: "Choose at least one action." });
  const values = columns({ actions });
  const moved = values.endpointUrl !== current.endpointUrl;
  if (moved) assertEndpointUrl(env, values.endpointUrl);
  const generation = current.endpointSecretGeneration + 1;
  const secret =
    values.endpointUrl && (moved || !current.endpointSecretSet) ? newEndpointSecret() : null;
  const sealed = secret ? await sealEndpointSecret(env, orgId, id, generation, secret) : null;
  const [row] = await db
    .update(mailFilter)
    .set({
      mailboxId: input.mailboxId,
      name: input.name,
      enabled: input.enabled,
      conditions: input.conditions,
      ...values,
      ...(secret
        ? { endpointSecret: sealed, endpointSecretGeneration: generation }
        : values.endpointUrl
          ? {}
          : { endpointSecret: null }),
      revision: input.revision + 1,
    })
    .where(
      and(
        eq(mailFilter.id, id),
        eq(mailFilter.organizationId, orgId),
        eq(mailFilter.revision, input.revision),
        admin(orgId, userId),
        targetsExist(orgId, { mailboxId: input.mailboxId, categoryId: values.categoryId }),
      ),
    )
    .returning(filterColumns);
  if (!row) throw conflict();
  return {
    filter: await savedView(db, orgId, row),
    ...(secret ? { endpointSecret: secret } : {}),
  };
}

/** A new signing secret for an automation that calls an endpoint. The old one
 * stops verifying with the next call. */
export async function rotateEndpointSecret(
  env: AppBindings,
  db: Database,
  orgId: string,
  userId: string,
  id: string,
  revision: number,
) {
  const current = await ownedFilter(db, orgId, id);
  if (!current.endpointUrl)
    throw new HTTPException(409, { message: "This automation doesn’t call an endpoint." });
  const generation = current.endpointSecretGeneration + 1,
    secret = newEndpointSecret();
  const sealed = await sealEndpointSecret(env, orgId, id, generation, secret);
  const [row] = await db
    .update(mailFilter)
    .set({ endpointSecret: sealed, endpointSecretGeneration: generation, revision: revision + 1 })
    .where(
      and(
        eq(mailFilter.id, id),
        eq(mailFilter.organizationId, orgId),
        eq(mailFilter.revision, revision),
        sql`${mailFilter.endpointUrl} IS NOT NULL`,
        admin(orgId, userId),
      ),
    )
    .returning(filterColumns);
  if (!row) throw conflict();
  return { filter: await savedView(db, orgId, row), endpointSecret: secret };
}

/** Journalled like forwarding rules (ADR 0217): a restore must not bring a
 * removed filter, and the addresses and words it held, back to act on new mail. */
export async function removeMailFilter(
  db: Database,
  orgId: string,
  userId: string,
  id: string,
  revision: number,
  journalEnv?: JournalBindings,
) {
  await ownedFilter(db, orgId, id);
  const journal = erasureEntry("mail_filter_removed", { organizationId: orgId, subjects: [id] });
  const [, [row]] = await db.batch([
    journalInsert(
      db,
      journal,
      sql`EXISTS (SELECT 1 FROM mail_filter WHERE id=${id} AND organization_id=${orgId} AND revision=${revision}) AND ${admin(orgId, userId)}`,
    ),
    db
      .delete(mailFilter)
      .where(
        and(
          eq(mailFilter.id, id),
          eq(mailFilter.organizationId, orgId),
          eq(mailFilter.revision, revision),
          admin(orgId, userId),
        ),
      )
      .returning({ id: mailFilter.id }),
  ]);
  if (!row) throw conflict();
  if (journalEnv) await flushAfterCommit(journalEnv, [journal]);
  return { removed: true as const };
}

/** Saves a complete order in one statement. A list that is not exactly the
 * workspace's current filters (one was added or removed meanwhile) changes nothing. */
export async function reorderMailFilters(
  db: Database,
  orgId: string,
  userId: string,
  ids: readonly string[],
) {
  if (new Set(ids).size !== ids.length)
    throw new HTTPException(422, { message: "Each filter can appear once." });
  const order = JSON.stringify(ids);
  const moved = await db
    .update(mailFilter)
    .set({
      position: sql`(SELECT j.key + 1 FROM json_each(${order}) j WHERE j.value = ${mailFilter.id})`,
    })
    .where(
      and(
        eq(mailFilter.organizationId, orgId),
        admin(orgId, userId),
        sql`(SELECT count(*) FROM mail_filter f WHERE f.organization_id=${orgId}) = ${ids.length}`,
        sql`(SELECT count(*) FROM mail_filter f WHERE f.organization_id=${orgId}
          AND f.id IN (SELECT value FROM json_each(${order}))) = ${ids.length}`,
      ),
    )
    .returning({ id: mailFilter.id });
  if (moved.length !== ids.length) throw conflict();
  return listMailFilters(db, orgId);
}

/** Arrival reads: the mailbox's enabled filters in order, and whether the
 * message has an attached file. Two statements for the caller's one batch. */
export function arrivalFilterReads(db: Database, message: Message) {
  return [
    db
      .select(filterColumns)
      .from(mailFilter)
      .where(
        and(
          eq(mailFilter.organizationId, message.organizationId),
          eq(mailFilter.enabled, true),
          or(isNull(mailFilter.mailboxId), eq(mailFilter.mailboxId, message.mailboxId)),
        ),
      )
      .orderBy(asc(mailFilter.position), asc(mailFilter.id))
      .limit(c.MAX_MAIL_FILTERS),
    db
      .select({ id: mailAttachment.id })
      .from(mailAttachment)
      .where(
        and(
          eq(mailAttachment.mailId, message.id),
          eq(mailAttachment.state, "ready"),
          eq(mailAttachment.disposition, "attachment"),
        ),
      )
      .limit(1),
  ] as const;
}

/** Which actions the workspace's filters ask for on this message. A filter
 * whose saved conditions cannot be read is reported by ID and skipped. */
export function arrivalFilterPlan(
  filters: readonly Row[],
  message: Message,
  hasAttachment: boolean,
  invalid: (filterId: string) => void,
) {
  const readable = filters.filter((saved) => {
    if (savedConditions(saved.conditions)) return true;
    invalid(saved.id);
    return false;
  });
  return mailFilterPlan(
    readable.map((row) => filterView(row)),
    {
      from: message.from,
      fromName: message.senderName,
      recipients: [message.to, ...message.headerTo, message.cc],
      subject: message.subject,
      text: message.text,
      hasAttachment,
    },
  );
}

/** A category without a model answer or a filter was chosen by a person (or an
 * agent acting for one). Filters leave such a message alone. */
export function manuallyFiled(
  message: Pick<Message, "categoryId" | "classificationModel" | "filterId">,
) {
  return (
    message.categoryId !== null && message.classificationModel === null && message.filterId === null
  );
}

/**
 * Applies a plan to a new incoming message in one guarded statement
 * (ADR 0233). It loses to anything a person decided meanwhile: a move, a spam
 * verdict, a snooze, a filing, an earlier filter run, or a contributing filter
 * that was edited, disabled or removed. Star and read need no guard: a filter
 * only ever stars and marks read, which cannot undo a person's own star or
 * read. A filter's category replaces the model's pick and reads as a filing
 * with no model, so it can never satisfy a category forwarding rule. Endpoint
 * calls are queued in the
 * same batch, only when the write went through (ADR 0251). Returns the
 * updated row and the queued call IDs, or null when nothing changed.
 */
export async function applyArrivalFilters(
  db: Database,
  orgId: string,
  message: Message,
  plan: MailFilterPlan,
  now = Date.now(),
): Promise<{ row: Message; callIds: string[] } | null> {
  const filed = plan.categoryId
    ? sql`EXISTS(SELECT 1 FROM mail_category c WHERE c.id=${plan.categoryId} AND c.organization_id=${orgId})`
    : null;
  // A category deleted since the filters were read leaves the message's own filing.
  const keep = <T>(column: AnyColumn, next: T) =>
    sql<T>`CASE WHEN ${filed} THEN ${next} ELSE ${column} END`;
  const folder: Message["folder"] | undefined = plan.trash ? "trash" : undefined;
  const contributing = JSON.stringify(plan.filters.map(({ id, revision }) => [id, revision]));
  const queued = await queueAutomationCalls(
    db,
    orgId,
    message.id,
    plan.filterId,
    plan.endpoints,
    now,
  );
  const update = db
    .update(mail)
    .set({
      filterId: plan.filterId,
      ...(plan.star ? { starred: true } : {}),
      ...(plan.markRead ? { unread: false } : {}),
      ...(folder ? { folder } : {}),
      ...(filed
        ? {
            categoryId: keep<string | null>(mail.categoryId, plan.categoryId),
            confidence: keep<number | null>(mail.confidence, null),
            classificationModel: keep<string | null>(mail.classificationModel, null),
            suggestedCategoryId: keep<string | null>(mail.suggestedCategoryId, null),
            suggestedNewCategory: keep<string | null>(mail.suggestedNewCategory, null),
          }
        : {}),
    })
    .where(
      and(
        eq(mail.id, message.id),
        eq(mail.organizationId, orgId),
        eq(mail.source, "inbound"),
        eq(mail.originFolder, "inbox"),
        eq(mail.folder, "inbox"),
        eq(mail.deliveryState, "idle"),
        ne(mail.spamVerdict, "spam"),
        eq(mail.spamRevision, message.spamRevision),
        isNull(mail.snoozedUntil),
        isNull(mail.filterId),
        // A person's filing (a category with no model answer) always stays,
        // including one made after `message` was read.
        sql`NOT (${mail.categoryId} IS NOT NULL AND ${mail.classificationModel} IS NULL)`,
        message.categoryId === null
          ? isNull(mail.categoryId)
          : eq(mail.categoryId, message.categoryId),
        message.classificationModel === null
          ? isNull(mail.classificationModel)
          : eq(mail.classificationModel, message.classificationModel),
        sql`(SELECT count(*) FROM mail_filter f JOIN json_each(${contributing}) j
          ON f.id = json_extract(j.value, '$[0]') AND f.revision = json_extract(j.value, '$[1]')
          WHERE f.organization_id=${orgId} AND f.enabled=1) = ${plan.filters.length}`,
      ),
    )
    .returning();
  const [[row], ...calls] = await db.batch([update, ...queued]);
  if (!row) return null;
  return { row, callIds: calls.flat().map(({ id }) => id) };
}
