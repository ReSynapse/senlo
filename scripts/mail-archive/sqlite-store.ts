/** Node adapter: one newly-created private directory/database per operation.
 * No application database or existing directory is ever opened. */
import { open, mkdir, realpath, lstat, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  ARCHIVE_STORE_LIMITS,
  ArchiveStoreError,
  archiveStoreKey,
  archiveStoreValue,
  archiveStoreQuery,
  archiveStorePrefix,
  type ArchiveStore,
  type ArchiveStoreQuery,
  type ArchiveStorePage,
} from "../../src/core/archive-store.ts";
function io(error: unknown): never {
  if (error instanceof ArchiveStoreError) throw error;
  const value = error as { code?: unknown; errcode?: unknown };
  throw new ArchiveStoreError(value?.code === "ENOSPC" || value?.errcode === 13 ? "quota" : "io");
}
function owned(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength > ARCHIVE_STORE_LIMITS.valueBytes)
    throw new ArchiveStoreError("io");
  return new Uint8Array(value);
}
export async function createSqliteArchiveStore(
  directory: string,
  signal?: AbortSignal,
): Promise<ArchiveStore> {
  if (
    !isAbsolute(directory) ||
    normalize(directory) !== directory ||
    directory === dirname(directory)
  )
    throw new ArchiveStoreError("invalid");
  if (signal?.aborted) throw new ArchiveStoreError("closed");
  let owns = false,
    db: DatabaseSync | undefined;
  try {
    if ((await realpath(dirname(directory))) !== dirname(directory))
      throw new ArchiveStoreError("invalid");
    await mkdir(directory, { mode: 0o700 });
    owns = true;
    const stats = await lstat(directory);
    if (
      !stats.isDirectory() ||
      stats.isSymbolicLink() ||
      (stats.mode & 0o777) !== 0o700 ||
      (process.getuid && stats.uid !== process.getuid())
    )
      throw new ArchiveStoreError("io");
    const handle = await open(join(directory, "index.sqlite"), "wx", 0o600);
    await handle.close();
    db = new DatabaseSync(join(directory, "index.sqlite"));
    // WAL still syncs every commit before insert resolves (synchronous=FULL), but
    // appends to one log instead of creating and deleting a rollback journal per
    // insert, which cost most of a large selection's time. The store is never
    // reopened, so the log is only removed with the directory.
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA temp_store=FILE; PRAGMA mmap_size=0; PRAGMA cache_size=-2048; CREATE TABLE record(key TEXT PRIMARY KEY COLLATE BINARY, bytes BLOB NOT NULL) WITHOUT ROWID;",
    );
  } catch (error) {
    db?.close();
    if (owns) await rm(directory, { recursive: true, force: true });
    return io(error);
  }
  const database = db;
  let closed = false,
    disposing: Promise<void> | undefined;
  function active() {
    if (closed || signal?.aborted) throw new ArchiveStoreError("closed");
  }
  async function dispose() {
    if (disposing) return disposing;
    closed = true;
    signal?.removeEventListener("abort", abort);
    disposing = (async () => {
      try {
        database.close();
        await rm(directory, { recursive: true, force: true });
      } catch (error) {
        io(error);
      }
    })();
    return disposing;
  }
  function abort() {
    void dispose().catch(() => {});
  }
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) {
    await dispose();
    throw new ArchiveStoreError("closed");
  }
  return {
    async insert(key, bytes) {
      active();
      archiveStoreKey(key);
      archiveStoreValue(bytes);
      try {
        return (
          database
            .prepare("INSERT INTO record(key,bytes) VALUES (?,?) ON CONFLICT(key) DO NOTHING")
            .run(key, bytes).changes === 1
        );
      } catch (error) {
        return io(error);
      }
    },
    async get(key) {
      active();
      archiveStoreKey(key);
      try {
        const row = database
          .prepare(
            "SELECT CASE WHEN typeof(bytes)='blob' AND length(bytes)<=? THEN bytes ELSE NULL END AS bytes FROM record WHERE key=?",
          )
          .get(ARCHIVE_STORE_LIMITS.valueBytes, key) as { bytes: unknown } | undefined;
        return row ? owned(row.bytes) : null;
      } catch (error) {
        return io(error);
      }
    },
    async page(query?: ArchiveStoreQuery): Promise<ArchiveStorePage> {
      active();
      const { prefix, after, limit, upper } = archiveStoreQuery(query);
      try {
        const rows = database
          .prepare(
            "SELECT key,CASE WHEN typeof(bytes)='blob' THEN length(bytes) ELSE -1 END AS size FROM record WHERE key>=? AND key<? AND key>? ORDER BY key LIMIT ?",
          )
          .all(prefix, upper, after, limit + 1) as { key: string; size: number }[];
        const records: ArchiveStorePage["records"] = [];
        let size = 0;
        for (const row of rows) {
          if (
            !Number.isSafeInteger(row.size) ||
            row.size < 0 ||
            row.size > ARCHIVE_STORE_LIMITS.valueBytes
          )
            throw new ArchiveStoreError("io");
          if (records.length === limit || size + row.size > ARCHIVE_STORE_LIMITS.pageBytes) break;
          const value = database.prepare("SELECT bytes FROM record WHERE key=?").get(row.key) as {
            bytes: Uint8Array;
          };
          records.push({ key: row.key, bytes: owned(value.bytes) });
          size += row.size;
        }
        return { records, nextCursor: rows.length > records.length ? records.at(-1)!.key : null };
      } catch (error) {
        return io(error);
      }
    },
    async count(prefix = "") {
      active();
      archiveStorePrefix(prefix);
      try {
        return Number(
          (
            database
              .prepare("SELECT count(*) AS count FROM record WHERE key>=? AND key<?")
              .get(prefix, prefix + "\x7f") as { count: number }
          ).count,
        );
      } catch (error) {
        return io(error);
      }
    },
    async delete(key) {
      active();
      archiveStoreKey(key);
      try {
        database.prepare("DELETE FROM record WHERE key=?").run(key);
      } catch (error) {
        io(error);
      }
    },
    dispose,
  };
}
