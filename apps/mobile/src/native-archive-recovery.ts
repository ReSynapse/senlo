import {
  encodeSourceImportRecovery,
  readSourceImportRecovery,
  type SourceImportRecoveryStore,
} from "../../../src/core/source-import-recovery.ts";
import { ArchiveStoreError } from "../../../src/core/archive-store.ts";
import { archiveSqlError, type ArchiveSqlPort } from "./native-archive-sql.ts";

/** Separate workflow request references without changing account/workspace
 * authority or the existing standard recovery key. */
export function nativeSourceImportRecoveryKey(
  scope: string,
  workflow: "standard" | "mapping" = "standard",
) {
  if (!scope || scope.length > 512 || !["standard", "mapping"].includes(workflow))
    throw new ArchiveStoreError("invalid");
  const key = workflow === "mapping" ? JSON.stringify(["source-mapping-v1", scope]) : scope;
  if (key.length > 512) throw new ArchiveStoreError("invalid");
  return key;
}

/** A durable dedicated connection, separate from cache indexes. The exact scope
 * is also embedded in the bounded typed reference; it is never server authority. */
export function createSqlSourceImportRecovery(
  db: ArchiveSqlPort,
  scope: string,
): {
  store: SourceImportRecoveryStore;
  close(): void;
} {
  let closed = false,
    databaseClosed = false;
  function active(key: string) {
    if (closed) throw new ArchiveStoreError("closed");
    if (!scope || scope.length > 512 || key !== scope) throw new ArchiveStoreError("invalid");
  }
  function canonical(raw: unknown): string {
    if (typeof raw !== "string") throw new ArchiveStoreError("io");
    try {
      const value = encodeSourceImportRecovery(scope, readSourceImportRecovery(raw, scope));
      if (value !== raw) throw new ArchiveStoreError("io");
      return value;
    } catch {
      throw new ArchiveStoreError("io");
    }
  }
  function read() {
    const rows = db.all(
      "SELECT CASE WHEN typeof(value)='text' AND length(CAST(value AS BLOB))<=32768 THEN value ELSE NULL END AS value FROM source_recovery_v1 WHERE scope=?",
      [scope],
    );
    if (rows.length > 1) throw new ArchiveStoreError("io");
    return rows[0] ? canonical(rows[0].value) : null;
  }
  function transaction(work: () => void) {
    let started = false;
    try {
      db.exec("BEGIN IMMEDIATE");
      started = true;
      work();
      db.exec("COMMIT");
    } catch (error) {
      if (started) {
        try {
          db.exec("ROLLBACK");
        } catch {
          /* Ambiguous commit remains an error. */
        }
      }
      throw archiveSqlError(error);
    }
  }
  try {
    active(scope);
    db.exec(
      "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS source_recovery_v1(scope TEXT PRIMARY KEY COLLATE BINARY, value TEXT NOT NULL) WITHOUT ROWID;",
    );
  } catch (error) {
    try {
      db.close();
    } catch {
      /* No reference was admitted. */
    }
    throw archiveSqlError(error);
  }
  return {
    store: {
      read(key) {
        active(key);
        try {
          return read();
        } catch (error) {
          throw archiveSqlError(error);
        }
      },
      write(key, value) {
        active(key);
        const checked = canonical(value);
        transaction(() => {
          const existing = read();
          if (existing !== null && existing !== checked) throw new ArchiveStoreError("invalid");
          db.run(
            "INSERT INTO source_recovery_v1(scope,value) VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET value=excluded.value",
            [scope, checked],
          );
        });
        if (read() !== checked) throw new ArchiveStoreError("io");
      },
      remove(key, expected) {
        active(key);
        const checked = canonical(expected);
        transaction(() => {
          const existing = read();
          if (existing === null) return;
          if (existing !== checked) throw new ArchiveStoreError("invalid");
          db.run("DELETE FROM source_recovery_v1 WHERE scope=? AND value=?", [scope, checked]);
        });
        if (read() !== null) throw new ArchiveStoreError("io");
      },
    },
    close() {
      closed = true;
      if (!databaseClosed) {
        try {
          db.close();
          databaseClosed = true;
        } catch (error) {
          throw archiveSqlError(error);
        }
      }
    },
  };
}
