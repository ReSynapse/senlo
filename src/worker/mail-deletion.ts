import { HTTPException } from "hono/http-exception";
import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { RETIRE_CONFLICT } from "./object-purge.ts";
import { NOTION_ERASED_TITLE, NOTION_TASK_ERASURE } from "./notion-task-erasure.ts";
import {
  erasureEntry,
  flushAfterCommit,
  journalStatement,
  type ErasureEntry,
} from "./erasure-journal.ts";
import {
  expiredDraftIntent,
  retainedDraftIntentPage,
  draftErasureBudget,
  type DraftErasureBudget,
} from "./agent-draft-retention.ts";

/** Delivery and forwarding states that still need the message row. */
const LIVE_FORWARD = "('classifying','held','pending','processing','retry','unknown')";
/** One owned Trash message whose dependent work has settled (ADR 0125).
 * Retention (ADR 0142) also admits Spam, but only after its folder age. */
export const eligibleSql = (
  id: string,
  org: string,
  expiry = "m.folder='trash'",
  requireRetiredIntents = false,
) => `EXISTS (SELECT 1 FROM mail m WHERE m.id=${id} AND m.organization_id=${org} AND ${expiry}
  AND m.delivery_state IN ('idle','sent')
  AND NOT EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.mail_id=m.id AND a.state IN ('sending','unknown'))
  AND NOT EXISTS (SELECT 1 FROM forward_delivery f WHERE f.mail_id=m.id AND f.state IN ${LIVE_FORWARD})
  AND NOT EXISTS (SELECT 1 FROM mail d WHERE d.organization_id=m.organization_id AND d.reply_to_id=m.id
    AND d.origin_folder='drafts' AND d.delivery_state<>'sent' AND d.folder<>'trash')
  ${requireRetiredIntents ? "AND NOT EXISTS (SELECT 1 FROM agent_draft_operation o WHERE o.organization_id=m.organization_id AND o.mail_id=m.id AND o.intent NOT LIKE 'expired-v1:%')" : ""})`;
/** Folders and cutoffs are server constants, never request input. */
export const retentionExpiry = (trashBefore: number, spamBefore: number) =>
  `((m.folder='trash' AND m.folder_changed_at<=${Math.floor(trashBefore)})
    OR (m.folder='spam' AND m.folder_changed_at<=${Math.floor(spamBefore)}))`;

interface Blocker {
  folder: string;
  delivery_state: string;
  sending: number;
  forwarding: number;
  replies: number;
}
async function blockers(env: AppBindings, orgId: string, id: string) {
  return env.DB.prepare(
    `SELECT m.folder,m.delivery_state,
      EXISTS (SELECT 1 FROM mail_send_attempt a WHERE a.mail_id=m.id AND a.state IN ('sending','unknown')) AS sending,
      EXISTS (SELECT 1 FROM forward_delivery f WHERE f.mail_id=m.id AND f.state IN ${LIVE_FORWARD}) AS forwarding,
      EXISTS (SELECT 1 FROM mail d WHERE d.organization_id=m.organization_id AND d.reply_to_id=m.id
        AND d.origin_folder='drafts' AND d.delivery_state<>'sent' AND d.folder<>'trash') AS replies
    FROM mail m WHERE m.id=? AND m.organization_id=?`,
  )
    .bind(id, orgId)
    .first<Blocker>();
}
function refusal(row: Blocker) {
  if (row.folder !== "trash") return "Move this message to Trash before deleting it forever.";
  if (!["idle", "sent"].includes(row.delivery_state) || row.sending)
    return "Resolve delivery before deleting this message.";
  if (row.forwarding) return "Forwarding is still in progress. Try again after it finishes.";
  if (row.replies) return "A draft replies to this message. Send or delete the draft first.";
  return null;
}

/** Removes the messages and their message-owned rows in one D1 batch.
 * Every statement repeats the message's own eligibility check, so a message
 * that changed meanwhile is kept while the others go.
 * Import originals stay as the existing content-addressed import tombstone
 * (mail_id becomes NULL), so a later import of the same source cannot recreate
 * it. Stored bytes are retired, not deleted (ADR 0157). Send journals stay for quotas/receipts with recipients and subject cleared;
 * Notion task attempts keep IDs and hashes but lose the copied task text.
 * `ids` must be in the order the caller listed them (Empty trash: oldest
 * first); the shared draft-history budget is spent in that order and a message
 * after the budget runs out is left for the next request. */
export async function deleteMany(
  env: AppBindings,
  orgId: string,
  ids: string[],
  expiry?: string,
  budget: DraftErasureBudget = draftErasureBudget(),
  // A person's deletion is journalled; retention re-runs from restored times.
  journalled = expiry === undefined,
) {
  const db = env.DB,
    now = Date.now();
  // Bound parameters: message ID, organization ID. Every write in the batch repeats it.
  const ELIGIBLE = eligibleSql("?", "?", expiry);
  const READY = eligibleSql("?", "?", expiry, true);
  const list = JSON.stringify(ids);
  // Several messages take the history in the caller's order: list position, then id.
  const intents = await retainedDraftIntentPage(
    db,
    "organization_id=? AND mail_id IN (SELECT value FROM json_each(?))",
    ids.length > 1 ? [list, orgId, list] : [orgId, list],
    budget,
    ids.length > 1 ? "(SELECT key FROM json_each(?) WHERE value=mail_id)" : undefined,
  );
  const plans: {
    id: string;
    journal: ErasureEntry | null;
    statements: D1PreparedStatement[];
    fences: number;
  }[] = [];
  let used = { rows: 0, bytes: 0 };
  const initial = { rows: budget.rows + intents.length, bytes: budget.bytes + sum(intents) };
  for (const [at, id] of ids.entries()) {
    // As if each later message read its own page: stop once the budget is spent.
    if (at > 0 && (initial.rows - used.rows <= 0 || initial.bytes - used.bytes <= 0)) break;
    const own = intents.filter((row) => row.mail_id === id);
    used = { rows: used.rows + own.length, bytes: used.bytes + sum(own) };
    const journal = journalled
      ? erasureEntry("mail_deleted", { organizationId: orgId, subjects: [id] }, now)
      : null;
    const statements: D1PreparedStatement[] = [];
    for (const row of own)
      statements.push(
        db
          .prepare(
            `UPDATE agent_draft_operation SET intent=? WHERE id=? AND organization_id=? AND intent=? AND ${ELIGIBLE}`,
          )
          .bind(
            await expiredDraftIntent(env.BETTER_AUTH_SECRET, row.id, row.intent),
            row.id,
            orgId,
            row.intent,
            id,
            orgId,
          ),
      );
    const fences = statements.length;
    statements.push(
      db
        .prepare(
          `UPDATE mail_send_attempt SET snapshot=json_set(snapshot,'$.to','','$.cc','','$.bcc','','$.subject','')
        WHERE mail_id=? AND organization_id=? AND ${READY}`,
        )
        .bind(id, orgId, id, orgId),
      // Task attempts keep IDs and hashes; their copied text goes with the mail.
      db
        .prepare(`${NOTION_TASK_ERASURE} AND ${READY}`)
        .bind(NOTION_ERASED_TITLE, orgId, orgId, id, id, orgId),
      db
        .prepare(`DELETE FROM forward_delivery WHERE mail_id=? AND organization_id=? AND ${READY}`)
        .bind(id, orgId, id, orgId),
      // Retire the stored bytes in the same batch that removes their last
      // reference; the delayed purge deletes them (ADR 0157). Import-journal
      // bytes stay referenced by the journal and are retired by its sweep.
      db
        .prepare(
          `INSERT INTO object_purge(object_key,retired_at)
        SELECT object_key,? FROM mail_attachment WHERE mail_id=? AND organization_id=?
          AND substr(object_key,1,12)='attachments/' AND ${READY}
        UNION ALL SELECT object_key,? FROM mail_original WHERE mail_id=? AND organization_id=?
          AND ingestion='inbound' AND substr(object_key,1,10)='originals/' AND ${READY}
        ${RETIRE_CONFLICT}`,
        )
        .bind(now, id, orgId, id, orgId, now, id, orgId, id, orgId),
    );
    statements.push(
      db
        .prepare(
          `UPDATE mail_attachment SET state='deleted' WHERE mail_id=? AND organization_id=? AND ${READY} RETURNING id,object_key`,
        )
        .bind(id, orgId, id, orgId),
      db
        .prepare(
          `DELETE FROM mail_original WHERE mail_id=? AND organization_id=? AND ingestion='inbound' AND ${READY}`,
        )
        .bind(id, orgId, id, orgId),
      ...(journal ? [journalStatement(db, journal, READY, [id, orgId])] : []),
    );
    statements.push(
      db
        .prepare(`DELETE FROM mail WHERE id=? AND organization_id=? AND ${READY} RETURNING id`)
        .bind(id, orgId, id, orgId),
    );
    plans.push({ id, journal, statements, fences });
  }
  // One batch; each message's statements carry its own guard, so a message
  // that changed is kept while the rest of the page goes.
  const results = plans.length ? await db.batch(plans.flatMap((plan) => plan.statements)) : [];
  const outcomes = new Map(ids.map((id) => [id, { deleted: false, more: false }]));
  const files: string[] = [],
    journals: ErasureEntry[] = [];
  let offset = 0;
  for (const plan of plans) {
    const own = results.slice(offset, (offset += plan.statements.length));
    const removed = own.at(-1) as D1Result<{ id: string }>;
    if (!removed.results.length) {
      outcomes.set(plan.id, {
        deleted: false,
        more: own.slice(0, plan.fences).some((result) => result.meta.changes > 0),
      });
      continue;
    }
    outcomes.set(plan.id, { deleted: true, more: false });
    // After the fences: send attempts, Notion tasks, forwarding, retirement, then files.
    const attachments = own[plan.fences + 4] as D1Result<{ id: string; object_key: string }>;
    for (const file of attachments.results)
      if (file.object_key.startsWith("attachments/")) files.push(file.id);
    if (plan.journal) journals.push(plan.journal);
  }
  await Promise.all([
    // Best effort after commit: the retired key no longer needs its row. The
    // nightly attachment sweep removes any row left here; import-journal rows
    // keep their bytes referenced until that sweep releases them.
    files.length &&
      db
        .prepare(
          "DELETE FROM mail_attachment WHERE id IN (SELECT value FROM json_each(?)) AND organization_id=? AND state='deleted'",
        )
        .bind(JSON.stringify(files), orgId)
        .run()
        .catch(() => {
          /* Retained for the bounded sweep. */
        }),
    // Each entry is copied on its own so the copies overlap; the cron retries.
    ...journals.map((journal) => flushAfterCommit(env, [journal])),
  ]);
  return ids.map((id) => outcomes.get(id)!);
}

const sum = (rows: { bytes: number }[]) => rows.reduce((total, row) => total + row.bytes, 0);

/** One message: the same guarded batch as `deleteMany`. */
export async function deleteOne(
  env: AppBindings,
  orgId: string,
  id: string,
  expiry?: string,
  budget: DraftErasureBudget = draftErasureBudget(),
) {
  return (await deleteMany(env, orgId, [id], expiry, budget))[0]!;
}

export async function deleteMailForever(env: AppBindings, orgId: string, id: string) {
  assertLiveService(env);
  const row = await blockers(env, orgId, id);
  if (!row) throw new HTTPException(404, { message: "Message not found." });
  const refused = refusal(row);
  if (refused) throw new HTTPException(409, { message: refused });
  const result = await deleteOne(env, orgId, id);
  if (!result.deleted && !result.more)
    throw new HTTPException(409, {
      message: "Message changed. Refresh and try again.",
    });
  return result;
}

const EMPTY_PAGE = 25;
/** The folders a person can empty, and each one's guard; never request text. */
const EMPTIED = {
  trash: { folder: "m.folder='trash'", label: "Trash" },
  spam: { folder: "m.folder='spam'", label: "Spam" },
} as const;
/** Bounded per request; the client repeats while `more` is true. Spam uses
 * the same guarded, journalled batch as Trash, with its own folder check. */
export async function emptyFolder(env: AppBindings, orgId: string, which: keyof typeof EMPTIED) {
  assertLiveService(env);
  const { folder, label } = EMPTIED[which];
  const owned = eligibleSql("t.id", "t.organization_id", folder);
  const page = await env.DB.prepare(
    `SELECT t.id FROM mail t WHERE t.organization_id=? AND t.folder=? AND ${owned}
    ORDER BY t.received_at, t.id LIMIT ?`,
  )
    .bind(orgId, which, EMPTY_PAGE)
    .all<{ id: string }>();
  let deleted = 0,
    progress = false;
  // One batch for the page; each message keeps its own guard and journal row.
  const results = page.results.length
    ? await deleteMany(
        env,
        orgId,
        page.results.map(({ id }) => id),
        folder,
        draftErasureBudget(),
        true,
      )
    : [];
  for (const result of results) {
    if (result.deleted) deleted++;
    progress ||= result.more;
  }
  const left = await env.DB.prepare(
    `SELECT count(*) AS total, coalesce(sum(CASE WHEN ${owned} THEN 1 ELSE 0 END),0) AS ready
    FROM mail t WHERE t.organization_id=? AND t.folder=?`,
  )
    .bind(orgId, which)
    .first<{ total: number; ready: number }>();
  const total = left?.total ?? 0,
    ready = left?.ready ?? 0;
  if (ready > 0 && !deleted && !progress)
    throw new HTTPException(409, {
      message: `Cleanup did not finish. Refresh ${label} and try again.`,
    });
  return {
    deleted,
    kept: total - ready,
    more: (deleted > 0 || progress) && ready > 0,
  };
}
