import { assertLiveService } from "./recovery-mode.ts";
import type { AppBindings } from "./env.ts";
import { KEY_COLUMNS } from "./object-references.ts";

/** Delayed purge of stored files (ADR 0157). No code path deletes a
 * `MAIL_FILES` object directly: callers retire its key into `object_purge`, and
 * the nightly purge deletes it once it has been retired longer than D1 Time
 * Travel can rewind and nothing references it again. A restore to any minute
 * of the window therefore finds every object D1 referenced at that minute. */
export const PURGE_DELAY_MS = 31 * 24 * 60 * 60 * 1000;
const PAGE = 100;
const PAGES = 10;

/** Import, source-journal and Drive prefixes, each keyed by the server-issued
 * ID of the row that owns it. ADRs 0043/0046/0078 keep these bytes while their
 * job, part, item or execution row exists (resumable work, backup audit,
 * replay); a Drive version keeps `drive/<version id>` (ADR 0161). Listing them
 * finds bytes left by cascades (account or workspace deletion) or by an upload
 * stored after its version row was swept. */
export const OWNED_PREFIXES = [
  { cursor: "import-chunks", prefix: "mail-import-v2/chunks/", owner: "mail_import_object" },
  { cursor: "import-sealed", prefix: "mail-import-v2/sealed/", owner: "mail_import_object" },
  { cursor: "source-parts", prefix: "mail-source/", owner: "mail_source_part" },
  { cursor: "source-items", prefix: "mail-source-item/", owner: "mail_source_item" },
  {
    cursor: "source-executions",
    prefix: "source-mapping-execution/",
    owner: "source_mapping_execution",
  },
  { cursor: "drive-versions", prefix: "drive/", owner: "drive_version" },
] as const;

/** SQL that is true while D1 still references the key in expression `k`: its
 * owner row exists (owned prefixes) or any stored key column names it. */
export function referencedSql(k: string) {
  const owners = OWNED_PREFIXES.map(({ prefix, owner }) => {
    const rest = `substr(${k},${prefix.length + 1})`;
    return `(substr(${k},1,${prefix.length})='${prefix}' AND EXISTS (SELECT 1 FROM ${owner} WHERE id=substr(${rest},1,instr(${rest}||'/','/')-1)))`;
  });
  const columns = KEY_COLUMNS.map(
    ([table, column]) => `EXISTS (SELECT 1 FROM ${table} WHERE ${column}=${k})`,
  );
  return `(${[...owners, ...columns].join(" OR ")})`;
}

/** Appended to an `INSERT INTO object_purge ... SELECT` whose batch removes the
 * key's last reference: a key already waiting takes the later retirement time. */
export const RETIRE_CONFLICT =
  "ON CONFLICT(object_key) DO UPDATE SET retired_at=max(retired_at,excluded.retired_at)";

/** Retires keys whose reference the same batch removes. */
export function retireKeys(db: D1Database, keys: readonly string[], at: number) {
  return db
    .prepare(
      `INSERT INTO object_purge(object_key,retired_at) SELECT value,? FROM json_each(?) WHERE true ${RETIRE_CONFLICT}`,
    )
    .bind(at, JSON.stringify(keys));
}

/** Orphan discovery: retires, in one statement, only listed keys nothing
 * references. A key already waiting keeps its time, so repeated listings never
 * postpone its purge. Returns how many keys were newly retired. */
export async function retireUnreferenced(db: D1Database, keys: readonly string[], at: number) {
  if (!keys.length) return 0;
  const result = await db
    .prepare(
      `INSERT INTO object_purge(object_key,retired_at) SELECT j.value,? FROM json_each(?) j
      WHERE NOT ${referencedSql("j.value")} ON CONFLICT(object_key) DO NOTHING`,
    )
    .bind(at, JSON.stringify(keys))
    .run();
  return result.meta.changes;
}

/** Nightly, bounded: deletes objects retired more than 31 days ago that nothing
 * references, then their rows. A referenced key is live again and leaves the
 * list. Repeating after a crash deletes nothing new: R2 deletes are idempotent
 * and keys are server-issued, so a purged key is never referenced again. */
export async function purgeRetiredObjects(env: AppBindings, now = Date.now()) {
  assertLiveService(env);
  const bucket = env.MAIL_FILES;
  if (!bucket) return { purged: 0, kept: 0 };
  const db = env.DB,
    cutoff = now - PURGE_DELAY_MS;
  let purged = 0,
    kept = 0;
  for (let round = 0; round < PAGES; round++) {
    const due = (
      await db
        .prepare(
          "SELECT object_key FROM object_purge WHERE retired_at<=? ORDER BY retired_at,object_key LIMIT ?",
        )
        .bind(cutoff, PAGE)
        .all<{ object_key: string }>()
    ).results.map((row) => row.object_key);
    if (!due.length) break;
    const listed = JSON.stringify(due),
      referenced = referencedSql("object_purge.object_key");
    // One transaction: referenced keys leave the list; the rest are still due.
    const [live, ready] = (await db.batch([
      db
        .prepare(
          `DELETE FROM object_purge WHERE object_key IN (SELECT value FROM json_each(?)) AND retired_at<=?
          AND ${referenced} RETURNING object_key`,
        )
        .bind(listed, cutoff),
      db
        .prepare(
          `SELECT object_key FROM object_purge WHERE object_key IN (SELECT value FROM json_each(?)) AND retired_at<=?
          AND NOT ${referenced}`,
        )
        .bind(listed, cutoff),
    ])) as [D1Result<{ object_key: string }>, D1Result<{ object_key: string }>];
    const doomed = ready.results.map((row) => row.object_key);
    if (doomed.length) {
      await bucket.delete(doomed);
      await db
        .prepare(
          "DELETE FROM object_purge WHERE object_key IN (SELECT value FROM json_each(?)) AND retired_at<=?",
        )
        .bind(JSON.stringify(doomed), cutoff)
        .run();
    }
    purged += doomed.length;
    kept += live.results.length;
    if (due.length < PAGE) break;
  }
  return { purged, kept };
}
