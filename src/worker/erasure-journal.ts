import { sql } from "drizzle-orm";
import type { Context } from "hono";
import type { AppBindings, AppEnv } from "./env.ts";
import type { Database } from "./db/client.ts";
import { erasureOutbox } from "./db/schema/erasure-journal.ts";
import { ROLES } from "../core/contracts/organizations.ts";

/**
 * Erasure journal (ADR 0157). Each user erasure adds one identifier-only row to
 * `erasure_outbox` inside the D1 batch that performs it, so the row commits
 * exactly when the erasure does. After commit the Worker copies the row to the
 * separate `ERASURE_JOURNAL` bucket and removes it; the minute cron retries.
 * The bucket is outside D1, so a Time Travel restore cannot rewind it, and the
 * restore replay (`scripts/operator/restore.ts`) deletes again everything
 * erased after the restore point. Membership removals, role changes and
 * cancelled invitations are journalled too, so a restore cannot hand access
 * back (ADR 0200). Entries hold kind, time and IDs only: never addresses,
 * subjects, content, credentials or tokens.
 */
export const ERASURE_KINDS = [
  "account_deleted",
  "workspace_deleted",
  "mail_deleted",
  "drive_deleted",
  "notion_disconnected",
  "sessions_revoked",
  "password_changed",
  "factor_changed",
  "recovery_used",
  "recovery_codes_changed",
  "passkey_removed",
  "member_removed",
  "member_role_changed",
  "invitation_canceled",
  "forward_rule_removed",
  "forward_destination_disabled",
  "mail_filter_removed",
  "category_deleted",
  "event_deleted",
  "event_occurrence_removed",
  "calendar_removed",
  "calendar_feed_revoked",
] as const;
export type ErasureKind = (typeof ERASURE_KINDS)[number];

export interface ErasureEntry {
  id: string;
  kind: ErasureKind;
  userId: string | null;
  organizationId: string | null;
  /** IDs the erasure names: messages, Drive items, deleted workspaces, a
   * connection, session, invitation, removed passkey row, forwarding rules or
   * destinations, filters,
   * categories or events; for a removed occurrence, the series and the
   * occurrence key (its scheduled start); for a role change, the new roles as `role-<name>`
   * (fixed names, never personal data). */
  subjects: string[];
  committedAt: number;
}

export function erasureEntry(
  kind: ErasureKind,
  ids: { userId?: string | null; organizationId?: string | null; subjects?: string[] },
  now = Date.now(),
): ErasureEntry {
  return {
    id: crypto.randomUUID(),
    kind,
    userId: ids.userId ?? null,
    organizationId: ids.organizationId ?? null,
    subjects: ids.subjects ?? [],
    committedAt: now,
  };
}

/** A membership Better Auth removed (removal or leaving). */
export function memberRemoved(organizationId: string, userId: string) {
  return erasureEntry("member_removed", { organizationId, userId });
}

/** A role Better Auth changed, naming the new roles. Null for a role outside
 * `ROLES`, which replay could not apply; the caller logs it. */
export function memberRoleChanged(organizationId: string, userId: string, role: string) {
  const roles = role.split(",").map((part) => part.trim());
  if (!roles.every((part) => (ROLES as readonly string[]).includes(part))) return null;
  return erasureEntry("member_role_changed", {
    organizationId,
    userId,
    subjects: roles.map((part) => `role-${part}`),
  });
}

const INSERT =
  "INSERT INTO erasure_outbox(id,kind,user_id,organization_id,subjects,committed_at) SELECT ?,?,?,?,?,?";
const values = (entry: ErasureEntry) => [
  entry.id,
  entry.kind,
  entry.userId,
  entry.organizationId,
  JSON.stringify(entry.subjects),
  entry.committedAt,
];

/** The outbox row for a raw D1 batch. `condition` repeats the erasure's own
 * guard so the row commits only when the erasure changed something. */
export function journalStatement(
  db: D1Database,
  entry: ErasureEntry,
  condition = "1",
  params: unknown[] = [],
) {
  return db.prepare(`${INSERT} WHERE ${condition}`).bind(...values(entry), ...params);
}

/** The same row for a Drizzle batch; `condition` is trusted SQL. */
export function journalInsert(db: Database, entry: ErasureEntry, condition = sql`1`) {
  const [id, kind, userId, organizationId, subjects, committedAt] = values(entry);
  return db
    .insert(erasureOutbox)
    .select(
      sql`SELECT ${id},${kind},${userId},${organizationId},${subjects},${committedAt} WHERE ${condition}`,
    );
}

/** `v1/<UTC day>/<committed ms>-<id>.json`: ordered by commit time within a day. */
export function journalKey(entry: Pick<ErasureEntry, "id" | "committedAt">) {
  const day = new Date(entry.committedAt).toISOString().slice(0, 10);
  return `v1/${day}/${String(entry.committedAt).padStart(13, "0")}-${entry.id}.json`;
}

export function journalBody(entry: ErasureEntry) {
  return JSON.stringify({ v: 1, ...entry });
}

interface OutboxRow {
  id: string;
  kind: ErasureKind;
  user_id: string | null;
  organization_id: string | null;
  subjects: string;
  committed_at: number;
}
export function outboxEntry(row: OutboxRow): ErasureEntry {
  return {
    id: row.id,
    kind: row.kind,
    userId: row.user_id,
    organizationId: row.organization_id,
    subjects: JSON.parse(row.subjects) as string[],
    committedAt: Number(row.committed_at),
  };
}

const FLUSH_LIMIT = 25;
/**
 * Copies outbox rows to the journal bucket, oldest first, then removes them.
 * Repeating is harmless: the key and bytes depend only on the row. Without the
 * binding the rows wait in D1 (local development without the bucket, or a
 * hosted environment before it is provisioned).
 */
export async function flushErasureJournal(
  env: Pick<AppBindings, "DB" | "ERASURE_JOURNAL">,
  options: { ids?: string[]; limit?: number } = {},
) {
  const bucket = env.ERASURE_JOURNAL;
  if (!bucket) return { flushed: 0, available: false };
  const limit = Math.max(1, Math.min(100, options.limit ?? FLUSH_LIMIT));
  const rows = (
    options.ids
      ? await env.DB.prepare(
          "SELECT * FROM erasure_outbox WHERE id IN (SELECT value FROM json_each(?)) ORDER BY committed_at,id LIMIT ?",
        )
          .bind(JSON.stringify(options.ids), limit)
          .all<OutboxRow>()
      : await env.DB.prepare("SELECT * FROM erasure_outbox ORDER BY committed_at,id LIMIT ?")
          .bind(limit)
          .all<OutboxRow>()
  ).results;
  let flushed = 0;
  for (const row of rows) {
    const entry = outboxEntry(row);
    await bucket.put(journalKey(entry), journalBody(entry), {
      httpMetadata: { contentType: "application/json" },
    });
    await env.DB.prepare("DELETE FROM erasure_outbox WHERE id=?").bind(entry.id).run();
    flushed++;
  }
  return { flushed, available: true };
}

export type JournalBindings = Pick<AppBindings, "DB" | "ERASURE_JOURNAL">;

/** Best effort right after the erasure commits; the minute cron retries. */
export async function flushAfterCommit(env: JournalBindings, entries: ErasureEntry[]) {
  if (!entries.length) return;
  try {
    await flushErasureJournal(env, { ids: entries.map((entry) => entry.id) });
  } catch {
    /* The row stays in the outbox for the cron. */
  }
}

/** For erasures whose D1 writes Better Auth commits itself (its session
 * revocation and password reset endpoints): the row is
 * written right after that commit. False means it was not written; the caller
 * logs that for the operator, since the restore replay would miss it. */
export async function recordErasure(
  env: Pick<AppBindings, "DB" | "ERASURE_JOURNAL">,
  entry: ErasureEntry,
) {
  try {
    await journalStatement(env.DB, entry).run();
  } catch {
    return false;
  }
  await flushAfterCommit(env, [entry]);
  return true;
}

/** `recordErasure` from a request, through the unguarded database: the
 * erasure may have revoked the session that made it. */
export async function recordProviderErasure(c: Context<AppEnv>, entry: ErasureEntry) {
  if (
    !(await recordErasure(
      { DB: c.var.accountSecurityDB, ERASURE_JOURNAL: c.env.ERASURE_JOURNAL },
      entry,
    ))
  )
    c.var.log.error("erasure.journal_failed", { erasureKind: entry.kind });
}

/** Outbox rows still waiting, for the nightly backlog check. */
export async function erasureBacklog(db: D1Database, now = Date.now()) {
  const row = await db
    .prepare("SELECT count(*) AS pending, min(committed_at) AS oldest FROM erasure_outbox")
    .first<{ pending: number; oldest: number | null }>();
  return {
    pending: row?.pending ?? 0,
    oldestAgeMs: row?.oldest === null || row?.oldest === undefined ? null : now - row.oldest,
  };
}
