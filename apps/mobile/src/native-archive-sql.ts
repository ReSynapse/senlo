import {
  ARCHIVE_STORE_LIMITS,
  ArchiveStoreError,
  archiveStoreKey,
  archiveStorePrefix,
  archiveStoreQuery,
  archiveStoreValue,
  type ArchiveStore,
} from "../../../src/core/archive-store.ts";

export type ArchiveSqlParameter = string | number | Uint8Array | null;
/** Synchronous SQL calls settle only after SQLite commits. Platform connections
 * are dedicated to this operation; no Expo or Node dependency enters this port. */
export interface ArchiveSqlPort {
  exec(sql: string): void;
  run(sql: string, params: readonly ArchiveSqlParameter[]): { changes: number };
  all(sql: string, params: readonly ArchiveSqlParameter[]): readonly Record<string, unknown>[];
  close(): void;
}
export function archiveSqlError(error: unknown): ArchiveStoreError {
  if (error instanceof ArchiveStoreError) return error;
  const code = error && typeof error === "object" && "code" in error ? error.code : null,
    errcode = error && typeof error === "object" && "errcode" in error ? error.errcode : null;
  // Expo bridges may preserve SQLite's fixed diagnostic without its integer
  // result code. Only classify known capacity diagnostics; never expose them.
  const nativeFull =
    error instanceof Error && /\bSQLITE_FULL\b|database or disk is full/i.test(error.message);
  return new ArchiveStoreError(
    code === "ENOSPC" || code === "SQLITE_FULL" || errcode === 13 || nativeFull ? "quota" : "io",
  );
}
function binary(value: unknown) {
  if (!(value instanceof Uint8Array) || value.byteLength > ARCHIVE_STORE_LIMITS.valueBytes)
    throw new ArchiveStoreError("io");
  return new Uint8Array(value);
}
function size(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new ArchiveStoreError("io");
  return value;
}
/** Takes ownership of a fresh exclusive database and its removal callback, even
 * when initialization fails. Never pass an existing application database. */
export async function createSqlArchiveStore(
  db: ArchiveSqlPort,
  options: { signal?: AbortSignal; removeFiles: () => Promise<void> },
): Promise<ArchiveStore> {
  let closed = false,
    databaseClosed = false,
    disposing: Promise<void> | undefined;
  function active() {
    if (closed || options.signal?.aborted) throw new ArchiveStoreError("closed");
  }
  async function dispose() {
    closed = true;
    options.signal?.removeEventListener("abort", aborted);
    if (disposing) return disposing;
    const attempt = (async () => {
      try {
        if (!databaseClosed) {
          db.close();
          databaseClosed = true;
        }
        await options.removeFiles();
      } catch (error) {
        throw archiveSqlError(error);
      }
    })();
    disposing = attempt;
    try {
      await attempt;
    } catch (error) {
      if (disposing === attempt) disposing = undefined;
      throw error;
    }
  }
  function aborted() {
    void dispose().catch(() => {});
  }
  try {
    active();
    db.exec(
      "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA temp_store=FILE; PRAGMA mmap_size=0; PRAGMA cache_size=-2048; PRAGMA busy_timeout=1000; CREATE TABLE archive_record(key TEXT PRIMARY KEY COLLATE BINARY, bytes BLOB NOT NULL) WITHOUT ROWID;",
    );
    active();
    options.signal?.addEventListener("abort", aborted, { once: true });
    active();
  } catch (error) {
    try {
      await dispose();
    } catch {
      throw new ArchiveStoreError("io");
    }
    throw archiveSqlError(error);
  }
  return {
    async insert(key, bytes) {
      active();
      archiveStoreKey(key);
      archiveStoreValue(bytes);
      try {
        // Expo57's synchronous native bridge rejects empty typed-array bindings.
        // Let SQLite construct the exact empty BLOB without crossing that bridge.
        const result =
          bytes.byteLength === 0
            ? db.run(
                "INSERT INTO archive_record(key,bytes) VALUES (?,zeroblob(0)) ON CONFLICT(key) DO NOTHING",
                [key],
              )
            : db.run(
                "INSERT INTO archive_record(key,bytes) VALUES (?,?) ON CONFLICT(key) DO NOTHING",
                [key, new Uint8Array(bytes)],
              );
        active();
        if (result.changes !== 0 && result.changes !== 1) throw new ArchiveStoreError("io");
        return result.changes === 1;
      } catch (error) {
        throw archiveSqlError(error);
      }
    },
    async get(key) {
      active();
      archiveStoreKey(key);
      try {
        const rows = db.all(
          "SELECT CASE WHEN typeof(bytes)='blob' AND length(bytes)<=? THEN bytes ELSE NULL END AS bytes FROM archive_record WHERE key=?",
          [ARCHIVE_STORE_LIMITS.valueBytes, key],
        );
        active();
        if (rows.length > 1) throw new ArchiveStoreError("io");
        return rows[0] ? binary(rows[0].bytes) : null;
      } catch (error) {
        throw archiveSqlError(error);
      }
    },
    async page(query) {
      active();
      const { prefix, after, upper, limit } = archiveStoreQuery(query);
      try {
        // Project slim metadata first: never fetch 64 one-MiB values just to
        // discover that their sum exceeds the one-MiB page ceiling.
        const rows = db.all(
            "SELECT key,CASE WHEN typeof(bytes)='blob' THEN length(bytes) ELSE -1 END AS size FROM archive_record WHERE key>=? AND key<? AND key>? ORDER BY key COLLATE BINARY LIMIT ?",
            [prefix, upper, after, limit + 1],
          ),
          records: { key: string; bytes: Uint8Array }[] = [];
        if (rows.length > limit + 1) throw new ArchiveStoreError("io");
        let total = 0,
          previous = after;
        for (const row of rows) {
          if (typeof row.key !== "string") throw new ArchiveStoreError("io");
          const key = archiveStoreKey(row.key),
            length = size(row.size);
          if (
            !key.startsWith(prefix) ||
            key <= previous ||
            length > ARCHIVE_STORE_LIMITS.valueBytes
          )
            throw new ArchiveStoreError("io");
          previous = key;
          if (records.length === limit || total + length > ARCHIVE_STORE_LIMITS.pageBytes) break;
          const values = db.all("SELECT bytes FROM archive_record WHERE key=?", [key]);
          active();
          if (values.length !== 1) throw new ArchiveStoreError("io");
          const bytes = binary(values[0]!.bytes);
          if (bytes.length !== length) throw new ArchiveStoreError("io");
          records.push({ key, bytes });
          total += length;
        }
        active();
        return {
          records,
          nextCursor: rows.length > records.length ? (records.at(-1)?.key ?? null) : null,
        };
      } catch (error) {
        throw archiveSqlError(error);
      }
    },
    async count(prefix = "") {
      active();
      archiveStorePrefix(prefix);
      try {
        const rows = db.all("SELECT count(*) AS count FROM archive_record WHERE key>=? AND key<?", [
          prefix,
          prefix + "\x7f",
        ]);
        active();
        if (rows.length !== 1) throw new ArchiveStoreError("io");
        return size(rows[0]!.count);
      } catch (error) {
        throw archiveSqlError(error);
      }
    },
    async delete(key) {
      active();
      archiveStoreKey(key);
      try {
        db.run("DELETE FROM archive_record WHERE key=?", [key]);
        active();
      } catch (error) {
        throw archiveSqlError(error);
      }
    },
    dispose,
  };
}
