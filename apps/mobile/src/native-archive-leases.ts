import { z } from "zod";
import { archiveSha256 } from "../../../src/core/archive-hash.ts";
import { utf16Bytes } from "../../../src/core/archive-metadata.ts";
import { ArchiveStoreError } from "../../../src/core/archive-store.ts";
import {
  ARCHIVE_REVIEW_CLEANUP_PAGE,
  type ArchiveReviewCleanupPort,
} from "../../../src/core/archive-review-cleanup.ts";
import { archiveSqlError, type ArchiveSqlPort } from "./native-archive-sql.ts";

export type NativeArchiveCacheKind = "index" | "source" | "share";
export interface NativeArchiveCacheLease {
  directory: string;
  assertCurrent(): void;
  beforeDispose(close: () => void | Promise<void>): () => void;
  dispose(): Promise<void>;
}
/** Implementations derive every path from a validated UUID under their fixed
 * namespaces. create rejects existing paths and cleans its own partial allocation on error;
 * open never creates a missing ownership database. */
export interface NativeArchiveLeaseFiles {
  create(id: string): ArchiveSqlPort;
  open(id: string): ArchiveSqlPort | null;
  directory(id: string): string;
  removeData(id: string): void;
  removeOwner(id: string): void;
}
const owner = z
  .object({
    id: z.uuid(),
    scope: z.string().regex(/^[a-f0-9]{64}$/),
    token: z.uuid(),
    kind: z.enum(["index", "source", "share"]),
  })
  .strict();
type Owner = z.output<typeof owner>;
function busy(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? error.code : null,
    result = "errcode" in error ? error.errcode : null;
  return (
    code === "SQLITE_BUSY" ||
    code === "SQLITE_LOCKED" ||
    result === 5 ||
    result === 6 ||
    (error instanceof Error && /database (?:is )?(?:locked|busy)/i.test(error.message))
  );
}
function parse(value: unknown): Owner {
  const checked = owner.safeParse(value);
  if (!checked.success) throw new ArchiveStoreError("io");
  return checked.data;
}
const equal = (a: Owner, b: Owner) =>
  a.id === b.id && a.scope === b.scope && a.token === b.token && a.kind === b.kind;
function proof(db: ArchiveSqlPort, expected: Owner) {
  const rows = db.all("SELECT id,scope,token,kind FROM archive_owner_v1 LIMIT 2", []);
  if (rows.length !== 1 || !equal(parse(rows[0]), expected)) throw new ArchiveStoreError("io");
}
/** The separate ownership database keeps BEGIN EXCLUSIVE for the lease lifetime.
 * Its OS lock dies with the process; data/index writes use different connections
 * and still commit normally. Registry reservations serialize cooperative file
 * creation; Expo's raw create calls are not an atomic exclusive-create primitive.
 * No private payload is admitted before the owned lock and registration commit. */
export function createSqlArchiveLeases(options: {
  registry: ArchiveSqlPort;
  files: NativeArchiveLeaseFiles;
  scope: string;
  newId: () => string;
}) {
  if (!options.scope || options.scope.length > 512) throw new ArchiveStoreError("invalid");
  const scope = archiveSha256(utf16Bytes(options.scope)),
    registry = options.registry,
    leases = new Set<NativeArchiveCacheLease>();
  let closed = false,
    registryClosed = false,
    disposing: Promise<void> | undefined;
  try {
    registry.exec(
      "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS archive_lease_v1(id TEXT PRIMARY KEY COLLATE BINARY,scope TEXT NOT NULL,token TEXT NOT NULL,kind TEXT NOT NULL) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS archive_lease_scope_v1 ON archive_lease_v1(scope,id); CREATE TABLE IF NOT EXISTS archive_reservation_v1(id TEXT PRIMARY KEY COLLATE BINARY,scope TEXT NOT NULL,token TEXT NOT NULL,kind TEXT NOT NULL) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS archive_reservation_scope_v1 ON archive_reservation_v1(scope,id);",
    );
  } catch (error) {
    try {
      registry.close();
    } catch {
      /* No payload was admitted. */
    }
    throw archiveSqlError(error);
  }
  function current(signal?: AbortSignal) {
    if (closed || signal?.aborted) throw new ArchiveStoreError("closed");
  }
  function registered(record: Owner, reserved = false) {
    const rows = registry.all(
      `SELECT id,scope,token,kind FROM ${reserved ? "archive_reservation_v1" : "archive_lease_v1"} WHERE id=? LIMIT 2`,
      [record.id],
    );
    if (rows.length !== 1 || !equal(parse(rows[0]), record)) throw new ArchiveStoreError("io");
  }
  function retire(record: Owner, allowMissing = false, reserved = false) {
    const table = reserved ? "archive_reservation_v1" : "archive_lease_v1";
    const rows = registry.all(`SELECT id,scope,token,kind FROM ${table} WHERE id=? LIMIT 2`, [
      record.id,
    ]);
    if (allowMissing && rows.length === 0) return;
    if (rows.length !== 1 || !equal(parse(rows[0]), record)) throw new ArchiveStoreError("io");
    const changed = registry.run(
      `DELETE FROM ${table} WHERE id=? AND scope=? AND token=? AND kind=?`,
      [record.id, record.scope, record.token, record.kind],
    );
    if (changed.changes !== 1) throw new ArchiveStoreError("io");
  }
  const cleanup: ArchiveReviewCleanupPort = {
    supported: () => !closed,
    async cleanup(requestedScope, input) {
      current(input.signal);
      if (
        requestedScope !== options.scope ||
        (input.after && !z.uuid().safeParse(input.after).success)
      )
        throw new ArchiveStoreError("invalid");
      const rows = registry.all(
        "SELECT * FROM (SELECT id,scope,token,kind,0 AS reserved FROM archive_lease_v1 UNION ALL SELECT id,scope,token,kind,1 AS reserved FROM archive_reservation_v1) WHERE scope=? AND id>? ORDER BY id COLLATE BINARY LIMIT ?",
        [scope, input.after ?? "", ARCHIVE_REVIEW_CLEANUP_PAGE + 1],
      );
      // Validate the entire bounded page before deleting anything.
      if (rows.length > ARCHIVE_REVIEW_CLEANUP_PAGE + 1) throw new ArchiveStoreError("io");
      const records = rows.map((row) => {
        if (row.reserved !== 0 && row.reserved !== 1) throw new ArchiveStoreError("io");
        const { reserved, ...value } = row;
        return { record: parse(value), reserved: reserved === 1 };
      });
      let previous = input.after ?? "";
      for (const { record } of records) {
        if (record.scope !== scope || record.id <= previous) throw new ArchiveStoreError("io");
        previous = record.id;
      }
      const page = records.slice(0, ARCHIVE_REVIEW_CLEANUP_PAGE),
        result = {
          removed: 0,
          inUse: 0,
          kept: 0,
          failed: 0,
          nextCursor: records.length > page.length ? page.at(-1)!.record.id : null,
        };
      for (const { record, reserved } of page) {
        current(input.signal);
        let db: ArchiveSqlPort | null = null,
          locked = false,
          registryLocked = false;
        try {
          // Allocation holds the same write lock while creating owner files.
          registry.exec("BEGIN IMMEDIATE");
          registryLocked = true;
          registered(record, reserved);
          db = options.files.open(record.id);
          if (!db) {
            result.kept++;
            continue;
          }
          db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
          locked = true;
          current(input.signal);
          registered(record, reserved);
          proof(db, record);
          options.files.removeData(record.id);
          retire(record, false, reserved);
          registry.exec("COMMIT");
          registryLocked = false;
          db.exec("ROLLBACK");
          locked = false;
          db.close();
          db = null;
          options.files.removeOwner(record.id);
          result.removed++;
        } catch (error) {
          if (!locked && busy(error)) result.inUse++;
          else result.failed++;
        } finally {
          if (registryLocked) {
            try {
              registry.exec("ROLLBACK");
            } catch {
              /* A lost commit receipt remains discoverable or already retired. */
            }
          }
          if (db) {
            try {
              if (locked) db.exec("ROLLBACK");
              db.close();
            } catch {
              /* Retained owner metadata permits retry. */
            }
          }
        }
      }
      current(input.signal);
      return result;
    },
  };
  return {
    cleanup,
    async reserveCache(
      kind: NativeArchiveCacheKind,
      signal?: AbortSignal,
    ): Promise<NativeArchiveCacheLease> {
      current(signal);
      const record = parse({ id: options.newId(), token: options.newId(), scope, kind });
      let db: ArchiveSqlPort | null = null,
        locked = false,
        admitted = false,
        owns = false,
        registryLocked = false,
        transitioned = false;
      try {
        registry.exec("BEGIN IMMEDIATE");
        registryLocked = true;
        if (registry.all("SELECT id FROM archive_lease_v1 WHERE id=? LIMIT 1", [record.id]).length)
          throw new ArchiveStoreError("invalid");
        const reserved = registry.run(
          "INSERT INTO archive_reservation_v1(id,scope,token,kind) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING",
          [record.id, record.scope, record.token, record.kind],
        );
        if (reserved.changes !== 1) throw new ArchiveStoreError("invalid");
        registry.exec("COMMIT");
        registryLocked = false;
        // Durable reservation precedes all filesystem mutation. Keep peers out
        // until the marker is complete and its separate OS lock is held.
        registry.exec("BEGIN IMMEDIATE");
        registryLocked = true;
        registered(record, true);
        db = options.files.create(record.id);
        owns = true;
        db.exec(
          "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; CREATE TABLE archive_owner_v1(id TEXT PRIMARY KEY,scope TEXT NOT NULL,token TEXT NOT NULL,kind TEXT NOT NULL);",
        );
        db.run("INSERT INTO archive_owner_v1(id,scope,token,kind) VALUES (?,?,?,?)", [
          record.id,
          record.scope,
          record.token,
          record.kind,
        ]);
        db.exec("BEGIN EXCLUSIVE");
        locked = true;
        proof(db, record);
        const inserted = registry.run(
          "INSERT INTO archive_lease_v1(id,scope,token,kind) VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING",
          [record.id, record.scope, record.token, record.kind],
        );
        if (inserted.changes !== 1) throw new ArchiveStoreError("invalid");
        retire(record, false, true);
        transitioned = true;
        registry.exec("COMMIT");
        registryLocked = false;
        admitted = true;
        registered(record);
        current(signal);
        const database = db,
          closers = new Set<() => void | Promise<void>>();
        let released = false,
          closing = false,
          release: Promise<void> | undefined,
          dataRemoved = false,
          retired = false,
          unlocked = false,
          databaseClosed = false;
        const lease: NativeArchiveCacheLease = {
          directory: options.files.directory(record.id),
          assertCurrent() {
            current(signal);
            if (closing || released) throw new ArchiveStoreError("closed");
          },
          beforeDispose(close) {
            lease.assertCurrent();
            closers.add(close);
            return () => closers.delete(close);
          },
          async dispose() {
            closing = true;
            if (released) return;
            if (release) return release;
            const attempt = (async () => {
              for (const close of closers) {
                await close();
                closers.delete(close);
              }
              if (!dataRemoved) {
                registered(record);
                proof(database, record);
                options.files.removeData(record.id);
                dataRemoved = true;
              }
              if (!retired) {
                retire(record, true);
                retired = true;
              }
              if (!unlocked) {
                database.exec("ROLLBACK");
                unlocked = true;
              }
              if (!databaseClosed) {
                database.close();
                databaseClosed = true;
              }
              options.files.removeOwner(record.id);
              released = true;
              leases.delete(lease);
            })().catch((error) => {
              release = undefined;
              throw archiveSqlError(error);
            });
            release = attempt;
            return attempt;
          },
        };
        leases.add(lease);
        return lease;
      } catch (error) {
        if (registryLocked) {
          try {
            registry.exec("ROLLBACK");
          } catch {
            /* Durable reservations remain discoverable after interrupted setup. */
          }
        }
        if (db) {
          try {
            if (locked) db.exec("ROLLBACK");
            db.close();
          } catch {
            /* No private payload was admitted to the caller. */
          }
        }
        if (owns && !admitted && !transitioned) {
          try {
            registry.exec("BEGIN IMMEDIATE");
            registered(record, true);
            options.files.removeData(record.id);
            options.files.removeOwner(record.id);
            retire(record, false, true);
            registry.exec("COMMIT");
          } catch {
            try {
              registry.exec("ROLLBACK");
            } catch {
              /* Empty allocation only; never enumerate neighbors. */
            }
          }
        }
        throw archiveSqlError(error);
      }
    },
    async dispose() {
      closed = true;
      if (disposing) return disposing;
      const attempt = (async () => {
        const results = await Promise.allSettled([...leases].map((lease) => lease.dispose()));
        if (results.some((result) => result.status === "rejected"))
          throw new ArchiveStoreError("io");
        if (!registryClosed) {
          registry.close();
          registryClosed = true;
        }
      })().catch((error) => {
        disposing = undefined;
        throw archiveSqlError(error);
      });
      disposing = attempt;
      return attempt;
    },
  };
}
