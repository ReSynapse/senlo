/** Platform-free synchronous SQL engine for the native durable adapter.
 * Every transaction uses a dedicated connection, BEGIN IMMEDIATE and no await.
 * A page is at most one MiB; iterators fetch one row at a time. This does not
 * confer source membership, category authority or approval for network writes. */
import { z } from "zod";
import {
  IMPORT_MAPPING_LIMITS,
  importMappingSource,
  type ImportMappingSource,
} from "../../../src/core/contracts/import-mapping.ts";
import {
  ImportMappingDraftError,
  decodeImportMappingRecovery,
  type ImportMappingDraftStorage,
  type ImportMappingStream,
} from "../../../src/core/import-mapping-draft.ts";
import {
  decodeImportMappingRoot,
  encodeImportMappingRoot,
  hashImportMappingRoot,
} from "../../../src/core/import-mapping-manifest.ts";
import {
  decodeImportMappingPending,
  type ImportMappingPendingStore,
} from "../../../src/core/import-mapping-pending.ts";
import {
  checkSourceMappingPublicationStorageKey,
  checkSourceMappingPublicationStoredReference,
  checkSourceMappingPublicationStoredAdmission,
  checkSourceMappingPublicationStoredAbandonment,
  type SourceMappingPublicationStorage,
  type SourceMappingPublicationHistory,
} from "../../../src/core/source-mapping-publication-storage.ts";
import {
  checkSourceMappingPublicationScope,
  decodeSourceMappingPublicationIntent,
  SourceMappingPublicationIntentError,
} from "../../../src/core/source-mapping-publication-intent.ts";
import { archiveSqlError, type ArchiveSqlPort } from "./native-archive-sql.ts";

const idSchema = z.uuid();
export interface NativeImportMappingDraftOptions {
  signal?: AbortSignal;
  /** Live review ownership, separate from the durable [user, workspace] scope. */
  isCurrent?: () => boolean;
}
export function nativeImportMappingScope(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 512) throw invalid();
  try {
    const owner: unknown = JSON.parse(value);
    if (
      !Array.isArray(owner) ||
      owner.length !== 2 ||
      owner.some((part) => typeof part !== "string" || !part) ||
      JSON.stringify(owner) !== value
    )
      throw invalid();
  } catch {
    throw invalid();
  }
  return value;
}
const same = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, n) => byte === b[n]);
const invalid = () => new ImportMappingDraftError("invalid");
const conflict = () => new ImportMappingDraftError("conflict");
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER) {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    Object.is(value, -0) ||
    value > max
  )
    throw invalid();
  return value;
}
function bytes(value: unknown, max: number) {
  if (!(value instanceof Uint8Array) || !value.length || value.length > max) throw invalid();
  return new Uint8Array(value);
}
function root(value: unknown) {
  const copied = bytes(value, IMPORT_MAPPING_LIMITS.rootBytes);
  const parsed = decodeImportMappingRoot(copied);
  if (!same(copied, encodeImportMappingRoot(parsed))) throw invalid();
  return { copied, parsed, digest: hashImportMappingRoot(parsed) };
}
function source(value: ImportMappingSource) {
  return JSON.stringify(importMappingSource.parse(value));
}
const HEADER = `SELECT CASE WHEN typeof(source)='text' AND length(CAST(source AS BLOB))<=2048 THEN source ELSE NULL END AS source,revision,
  CASE WHEN root IS NULL THEN NULL WHEN typeof(root)='blob' AND length(root)<=16384 THEN root ELSE 0 END AS root
  FROM mapping_draft WHERE scope=? AND id=?`;

export function createSqlImportMappingDraftStorage(
  db: ArchiveSqlPort,
  owner: string,
  options: NativeImportMappingDraftOptions = {},
): {
  storage: ImportMappingDraftStorage;
  pending: ImportMappingPendingStore;
  publications: SourceMappingPublicationStorage;
  close(): Promise<void>;
} {
  let closed = false,
    databaseClosed = false;
  const signal = options.signal,
    isCurrent = options.isCurrent;
  function active(scope: string, id?: string) {
    if (closed || signal?.aborted || isCurrent?.() === false) {
      closed = true;
      throw new ImportMappingDraftError("aborted");
    }
    if (scope !== owner) throw invalid();
    if (id !== undefined) idSchema.parse(id);
  }
  function call<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (
        error instanceof ImportMappingDraftError ||
        error instanceof SourceMappingPublicationIntentError
      )
        throw error;
      // Raw SQLite errors can include private statement/binding details.
      throw archiveSqlError(error);
    }
  }
  function access<T>(work: () => T): T {
    active(owner);
    const result = call(work);
    active(owner);
    return result;
  }
  function transaction<T>(work: () => T): T {
    return access(() => {
      let began = false;
      try {
        db.exec("BEGIN IMMEDIATE");
        began = true;
        const result = work();
        active(owner);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        if (began) {
          try {
            db.exec("ROLLBACK");
          } catch {
            /* Lost COMMIT receipt stays ambiguous. */
          }
        }
        throw error;
      }
    });
  }
  function header(id: string) {
    const row = db.all(HEADER, [owner, id])[0];
    if (!row) return null;
    if (typeof row.source !== "string" || row.source.length > 512) throw invalid();
    const parsed = importMappingSource.parse(JSON.parse(row.source));
    if (source(parsed) !== row.source) throw invalid();
    const sealed = row.root === null ? null : root(row.root);
    if (sealed && source(sealed.parsed.source) !== source(parsed)) throw invalid();
    return { source: parsed, revision: integer(row.revision), rootBytes: sealed?.copied ?? null };
  }
  function page(id: string, stream: ImportMappingStream, index: number) {
    const row = db.all(
      `SELECT CASE WHEN typeof(bytes)='blob' AND length(bytes) BETWEEN 1 AND 1048576 THEN bytes ELSE NULL END AS bytes
      FROM mapping_page WHERE scope=? AND id=? AND stream=? AND idx=?`,
      [owner, id, stream, index],
    )[0];
    return row ? bytes(row.bytes, IMPORT_MAPPING_LIMITS.pageBytes) : null;
  }
  function reference() {
    const row = db.all(
      `SELECT CASE WHEN typeof(value)='text' AND length(CAST(value AS BLOB))<=32768 THEN value ELSE NULL END AS value
      FROM mapping_reference WHERE scope=?`,
      [owner],
    )[0];
    if (!row) return null;
    if (typeof row.value !== "string") throw invalid();
    decodeImportMappingRecovery(row.value, owner);
    return row.value;
  }
  function pendingValue() {
    const row = db.all(
      "SELECT CASE WHEN typeof(value)='text' AND length(CAST(value AS BLOB))<=32768 THEN value ELSE NULL END AS value FROM mapping_pending WHERE scope=?",
      [owner],
    )[0];
    if (!row) return null;
    if (typeof row.value !== "string") throw invalid();
    decodeImportMappingPending(row.value, owner);
    return row.value;
  }
  function publicationHistory(id: string): SourceMappingPublicationHistory | null {
    const row = db.all(
      "SELECT CASE WHEN typeof(reference)='text' AND length(CAST(reference AS BLOB))<=8192 THEN reference END reference,CASE WHEN typeof(source_journal_id)='text' AND length(CAST(source_journal_id AS BLOB))=36 THEN source_journal_id END source_journal_id,admitted,abandoned FROM mapping_publication_history WHERE scope=? AND publication_id=?",
      [owner, id],
    )[0];
    if (!row) return null;
    if (
      typeof row.reference !== "string" ||
      typeof row.source_journal_id !== "string" ||
      (row.admitted !== 0 && row.admitted !== 1) ||
      (row.abandoned !== 0 && row.abandoned !== 1) ||
      (row.admitted === 1 && row.abandoned === 1)
    )
      throw new SourceMappingPublicationIntentError("invalid");
    const binding = checkSourceMappingPublicationStoredReference(
      owner,
      row.source_journal_id,
      row.reference,
    );
    if (binding.publicationId !== id) throw new SourceMappingPublicationIntentError("conflict");
    return {
      reference: row.reference,
      admitted: row.admitted === 1,
      abandoned: row.abandoned === 1,
    };
  }
  function publicationReference(sourceId: string): string | null {
    const row = db.all(
      "SELECT CASE WHEN typeof(publication_id)='text' AND length(CAST(publication_id AS BLOB))=36 THEN publication_id END publication_id FROM mapping_publication_reference WHERE scope=? AND source_journal_id=?",
      [owner, sourceId],
    )[0];
    if (!row) return null;
    if (typeof row.publication_id !== "string")
      throw new SourceMappingPublicationIntentError("invalid");
    checkSourceMappingPublicationStorageKey(owner, row.publication_id);
    const saved = publicationHistory(row.publication_id);
    if (!saved || saved.abandoned) throw new SourceMappingPublicationIntentError("invalid");
    checkSourceMappingPublicationStoredReference(owner, sourceId, saved.reference);
    return saved.reference;
  }
  function retired(id: string) {
    return !!db.all("SELECT 1 FROM mapping_retired WHERE scope=? AND id=?", [owner, id])[0];
  }
  function streamName(value: string): asserts value is ImportMappingStream {
    if (value !== "catalog" && value !== "rules") throw invalid();
  }
  function ownedSeal(referenceValue: string) {
    const decoded = decodeImportMappingRecovery(referenceValue, owner),
      saved = header(decoded.draftId);
    if (
      !saved?.rootBytes ||
      root(saved.rootBytes).digest !== hashImportMappingRoot(decoded.root) ||
      source(saved.source) !== source(decoded.root.source)
    )
      throw invalid();
    return decoded;
  }
  try {
    nativeImportMappingScope(owner);
    active(owner);
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS mapping_meta(id INTEGER PRIMARY KEY CHECK(id=1),format TEXT NOT NULL);
      INSERT OR IGNORE INTO mapping_meta VALUES(1,'senlo-native-import-mapping-sql-v1');
      CREATE TABLE IF NOT EXISTS mapping_draft(scope TEXT COLLATE BINARY NOT NULL,id TEXT COLLATE BINARY NOT NULL,source TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,catalog_pages INTEGER NOT NULL DEFAULT 0,catalog_bytes INTEGER NOT NULL DEFAULT 0,
        rules_pages INTEGER NOT NULL DEFAULT 0,rules_bytes INTEGER NOT NULL DEFAULT 0,root BLOB,PRIMARY KEY(scope,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mapping_page(scope TEXT COLLATE BINARY NOT NULL,id TEXT COLLATE BINARY NOT NULL,stream TEXT NOT NULL CHECK(stream IN ('catalog','rules')),
        idx INTEGER NOT NULL CHECK(idx>=0),bytes BLOB NOT NULL CHECK(typeof(bytes)='blob' AND length(bytes) BETWEEN 1 AND 1048576),
        PRIMARY KEY(scope,id,stream,idx),FOREIGN KEY(scope,id) REFERENCES mapping_draft(scope,id) ON DELETE CASCADE) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mapping_reference(scope TEXT PRIMARY KEY COLLATE BINARY,value TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mapping_pending(scope TEXT PRIMARY KEY COLLATE BINARY,value TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mapping_retired(scope TEXT COLLATE BINARY NOT NULL,id TEXT COLLATE BINARY NOT NULL,PRIMARY KEY(scope,id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mapping_publication_history(scope TEXT COLLATE BINARY NOT NULL,publication_id TEXT COLLATE BINARY NOT NULL,source_journal_id TEXT COLLATE BINARY NOT NULL,reference TEXT NOT NULL,admitted INTEGER NOT NULL DEFAULT 0 CHECK(admitted IN (0,1)),PRIMARY KEY(scope,publication_id)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mapping_publication_reference(scope TEXT COLLATE BINARY NOT NULL,source_journal_id TEXT COLLATE BINARY NOT NULL,publication_id TEXT COLLATE BINARY NOT NULL,PRIMARY KEY(scope,source_journal_id),FOREIGN KEY(scope,publication_id) REFERENCES mapping_publication_history(scope,publication_id)) WITHOUT ROWID;`);
    const format = db.all("SELECT format FROM mapping_meta WHERE id=1", [])[0]?.format;
    if (
      format !== "senlo-native-import-mapping-sql-v1" &&
      format !== "senlo-native-import-mapping-sql-v2"
    )
      throw invalid();
    transaction(() => {
      const columns = db.all("PRAGMA table_info(mapping_publication_history)", []);
      if (!columns.some((column) => column.name === "abandoned"))
        db.exec(
          "ALTER TABLE mapping_publication_history ADD COLUMN abandoned INTEGER NOT NULL DEFAULT 0 CHECK(abandoned IN (0,1) AND (admitted=0 OR abandoned=0))",
        );
      db.exec(`CREATE TRIGGER IF NOT EXISTS mapping_publication_admission_fence BEFORE UPDATE OF admitted ON mapping_publication_history
        WHEN OLD.abandoned=1 AND NEW.admitted!=0 BEGIN SELECT RAISE(ABORT,'Publication identity is fenced'); END;
        CREATE TRIGGER IF NOT EXISTS mapping_publication_pointer_insert_fence BEFORE INSERT ON mapping_publication_reference
        WHEN EXISTS(SELECT 1 FROM mapping_publication_history h WHERE h.scope=NEW.scope AND h.publication_id=NEW.publication_id AND h.abandoned=1)
        BEGIN SELECT RAISE(ABORT,'Publication identity is fenced'); END;
        CREATE TRIGGER IF NOT EXISTS mapping_publication_pointer_update_fence BEFORE UPDATE ON mapping_publication_reference
        WHEN EXISTS(SELECT 1 FROM mapping_publication_history h WHERE h.scope=NEW.scope AND h.publication_id=NEW.publication_id AND h.abandoned=1)
        BEGIN SELECT RAISE(ABORT,'Publication identity is fenced'); END;`);
      db.exec("UPDATE mapping_meta SET format='senlo-native-import-mapping-sql-v2' WHERE id=1");
    });
    if (
      db.all("SELECT format FROM mapping_meta WHERE id=1", [])[0]?.format !==
        "senlo-native-import-mapping-sql-v2" ||
      db.all("PRAGMA foreign_keys", [])[0]?.foreign_keys !== 1 ||
      db.all("PRAGMA synchronous", [])[0]?.synchronous !== 2 ||
      db.all("PRAGMA journal_mode", [])[0]?.journal_mode !== "delete"
    )
      throw invalid();
  } catch (error) {
    try {
      db.close();
    } catch {
      /* Never delete durable data on initialization failure. */
    }
    throw archiveSqlError(error);
  }
  const storage: ImportMappingDraftStorage = {
    async begin(scope, id, binding) {
      active(scope, id);
      const encoded = source(binding);
      transaction(() => {
        if (retired(id)) throw conflict();
        db.run("INSERT OR IGNORE INTO mapping_draft(scope,id,source) VALUES(?,?,?)", [
          owner,
          id,
          encoded,
        ]);
        if (source(header(id)!.source) !== encoded) throw conflict();
      });
      access(() => {
        if (retired(id) || source(header(id)!.source) !== encoded) throw conflict();
      });
    },
    async insertPage(scope, id, stream, index, input) {
      active(scope, id);
      streamName(stream);
      integer(index, IMPORT_MAPPING_LIMITS.logicalBytes - 1);
      const copied = bytes(input, IMPORT_MAPPING_LIMITS.pageBytes);
      transaction(() => {
        const saved = header(id);
        if (!saved || retired(id)) throw conflict();
        const old = page(id, stream, index);
        if (old) {
          if (!same(old, copied)) throw conflict();
          return;
        }
        if (saved.rootBytes) throw conflict();
        const counters = db.all(
          "SELECT catalog_pages,catalog_bytes,rules_pages,rules_bytes FROM mapping_draft WHERE scope=? AND id=?",
          [owner, id],
        )[0]!;
        const count = integer(counters[stream + "_pages"], IMPORT_MAPPING_LIMITS.logicalBytes),
          total = integer(counters[stream + "_bytes"], IMPORT_MAPPING_LIMITS.logicalBytes);
        const allBytes =
          integer(counters.catalog_bytes, IMPORT_MAPPING_LIMITS.logicalBytes) +
          integer(counters.rules_bytes, IMPORT_MAPPING_LIMITS.logicalBytes);
        if (
          count >= IMPORT_MAPPING_LIMITS.logicalBytes ||
          copied.length > IMPORT_MAPPING_LIMITS.logicalBytes - total ||
          copied.length > IMPORT_MAPPING_LIMITS.logicalBytes - allBytes ||
          saved.revision >= Number.MAX_SAFE_INTEGER
        )
          throw invalid();
        db.run("INSERT INTO mapping_page(scope,id,stream,idx,bytes) VALUES(?,?,?,?,?)", [
          owner,
          id,
          stream,
          index,
          copied,
        ]);
        // Column names come only from the fixed two-value stream enum above.
        if (
          db.run(
            `UPDATE mapping_draft SET revision=revision+1,${stream}_pages=${stream}_pages+1,${stream}_bytes=${stream}_bytes+? WHERE scope=? AND id=? AND revision=? AND root IS NULL`,
            [copied.length, owner, id, saved.revision],
          ).changes !== 1
        )
          throw conflict();
      });
      access(() => {
        const saved = page(id, stream, index);
        if (!saved || !same(saved, copied)) throw conflict();
      });
    },
    async readHeader(scope, id) {
      active(scope, id);
      return access(() => header(id));
    },
    async *pages(scope, id, stream) {
      active(scope, id);
      streamName(stream);
      let after = -1;
      for (;;) {
        active(scope, id);
        const row = access(
          () =>
            db.all(
              `SELECT idx,CASE WHEN typeof(bytes)='blob' AND length(bytes) BETWEEN 1 AND 1048576 THEN bytes ELSE NULL END AS bytes
          FROM mapping_page WHERE scope=? AND id=? AND stream=? AND idx>? ORDER BY idx LIMIT 1`,
              [owner, id, stream, after],
            )[0],
        );
        if (!row) return;
        const index = integer(row.idx, IMPORT_MAPPING_LIMITS.logicalBytes - 1);
        if (index <= after) throw invalid();
        after = index;
        yield bytes(row.bytes, IMPORT_MAPPING_LIMITS.pageBytes);
      }
    },
    async seal(scope, id, revision, input) {
      active(scope, id);
      integer(revision);
      const checked = root(input);
      const changed = transaction(() => {
        const saved = header(id);
        if (!saved || retired(id)) return false;
        if (source(saved.source) !== source(checked.parsed.source)) throw conflict();
        if (saved.rootBytes || saved.revision !== revision) return false;
        const counters = db.all(
          "SELECT catalog_pages,catalog_bytes,rules_pages,rules_bytes FROM mapping_draft WHERE scope=? AND id=?",
          [owner, id],
        )[0]!;
        for (const stream of ["catalog", "rules"] as const)
          if (
            integer(counters[stream + "_pages"]) !== checked.parsed[stream].pages ||
            integer(counters[stream + "_bytes"]) !== checked.parsed[stream].bytes
          )
            throw invalid();
        return (
          db.run(
            "UPDATE mapping_draft SET root=? WHERE scope=? AND id=? AND revision=? AND root IS NULL",
            [checked.copied, owner, id, revision],
          ).changes === 1
        );
      });
      if (changed)
        access(() => {
          const saved = header(id);
          if (
            !saved?.rootBytes ||
            saved.revision !== revision ||
            !same(saved.rootBytes, checked.copied)
          )
            throw conflict();
        });
      return changed;
    },
    async readReference(scope) {
      active(scope);
      return access(reference);
    },
    async compareExchangeReference(scope, expected, next) {
      active(scope);
      if (expected !== null) decodeImportMappingRecovery(expected, owner);
      decodeImportMappingRecovery(next, owner);
      const changed = transaction(() => {
        if (reference() !== expected) return false;
        ownedSeal(next);
        db.run(
          "INSERT INTO mapping_reference(scope,value) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET value=excluded.value",
          [owner, next],
        );
        return true;
      });
      if (changed)
        access(() => {
          if (reference() !== next) throw conflict();
        });
      return changed;
    },
    async retire(scope, id, digest, expected) {
      active(scope, id);
      const decoded = decodeImportMappingRecovery(expected, owner);
      if (decoded.draftId !== id || hashImportMappingRoot(decoded.root) !== digest) throw invalid();
      const changed = transaction(() => {
        const current = reference(),
          saved = header(id);
        if (current === null && saved === null) {
          db.run("INSERT OR IGNORE INTO mapping_retired(scope,id) VALUES(?,?)", [owner, id]);
          return true;
        }
        if (current !== expected || !saved?.rootBytes || root(saved.rootBytes).digest !== digest)
          return false;
        db.run("DELETE FROM mapping_reference WHERE scope=? AND value=?", [owner, expected]);
        db.run("INSERT OR IGNORE INTO mapping_retired(scope,id) VALUES(?,?)", [owner, id]);
        db.run("DELETE FROM mapping_draft WHERE scope=? AND id=?", [owner, id]);
        return true;
      });
      if (changed)
        access(() => {
          if (header(id) !== null || !retired(id) || reference() === expected) throw conflict();
        });
      return changed;
    },
  };
  const pending: ImportMappingPendingStore = {
    async readPending(scope) {
      active(scope);
      return access(pendingValue);
    },
    async compareExchangePending(scope, expected, next) {
      active(scope);
      const frozenNext = next,
        frozenExpected = expected;
      const selected = decodeImportMappingPending(frozenNext, owner),
        target = decodeImportMappingRecovery(selected.nextReference, owner);
      if (frozenExpected !== null) decodeImportMappingPending(frozenExpected, owner);
      const changed = transaction(() => {
        const old = pendingValue();
        if (old !== frozenExpected || (old !== null && old !== frozenNext)) return false;
        if (retired(target.draftId)) return false;
        if (old === null && reference() !== selected.expectedReference) return false;
        const saved = header(target.draftId);
        if (
          saved &&
          (source(saved.source) !== source(target.root.source) ||
            (saved.rootBytes &&
              root(saved.rootBytes).digest !== hashImportMappingRoot(target.root)))
        )
          throw conflict();
        db.run(
          "INSERT INTO mapping_pending(scope,value) VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET value=excluded.value",
          [owner, frozenNext],
        );
        return true;
      });
      if (changed)
        access(() => {
          if (pendingValue() !== frozenNext) throw conflict();
        });
      return changed;
    },
    async clearPending(scope, expected) {
      active(scope);
      const selected = decodeImportMappingPending(expected, owner);
      const changed = transaction(() => {
        if (pendingValue() !== expected || reference() !== selected.nextReference) return false;
        ownedSeal(selected.nextReference);
        db.run("DELETE FROM mapping_pending WHERE scope=? AND value=?", [owner, expected]);
        return true;
      });
      if (changed)
        access(() => {
          if (pendingValue() === expected) throw conflict();
        });
      return changed;
    },
    async abandonPending(scope, expected) {
      active(scope);
      const selected = decodeImportMappingPending(expected, owner),
        target = decodeImportMappingRecovery(selected.nextReference, owner);
      const changed = transaction(() => {
        if (pendingValue() !== expected || reference() === selected.nextReference) return false;
        const saved = header(target.draftId);
        if (
          saved &&
          (source(saved.source) !== source(target.root.source) ||
            (saved.rootBytes &&
              root(saved.rootBytes).digest !== hashImportMappingRoot(target.root)))
        )
          throw conflict();
        db.run("INSERT OR IGNORE INTO mapping_retired(scope,id) VALUES(?,?)", [
          owner,
          target.draftId,
        ]);
        db.run("DELETE FROM mapping_draft WHERE scope=? AND id=?", [owner, target.draftId]);
        db.run("DELETE FROM mapping_pending WHERE scope=? AND value=?", [owner, expected]);
        return true;
      });
      if (changed)
        access(() => {
          if (
            header(target.draftId) !== null ||
            !retired(target.draftId) ||
            pendingValue() === expected
          )
            throw conflict();
        });
      return changed;
    },
  };
  const publications: SourceMappingPublicationStorage = {
    async readReference(scope, sourceJournalId) {
      active(scope);
      checkSourceMappingPublicationStorageKey(scope, sourceJournalId);
      return access(() => publicationReference(sourceJournalId));
    },
    async readHistory(scope, publicationId) {
      active(scope);
      checkSourceMappingPublicationStorageKey(scope, publicationId);
      return access(() => publicationHistory(publicationId));
    },
    async compareExchangeReference(scope, sourceJournalId, expected, next) {
      active(scope);
      const frozenExpected = expected,
        frozenNext = next,
        selected = checkSourceMappingPublicationStoredReference(scope, sourceJournalId, frozenNext);
      if (frozenExpected !== null)
        checkSourceMappingPublicationStoredReference(scope, sourceJournalId, frozenExpected);
      const changed = transaction(() => {
        const historical = publicationHistory(selected.publicationId);
        if (historical && historical.reference !== frozenNext)
          throw new SourceMappingPublicationIntentError("conflict");
        if (historical?.abandoned) return false;
        const current = publicationReference(sourceJournalId);
        if (current !== frozenExpected) return false;
        if (current !== null && current !== frozenNext) {
          const previous = decodeSourceMappingPublicationIntent(current, scope),
            saved = publicationHistory(previous.publicationId);
          if (!saved?.admitted) return false;
        }
        if (!historical)
          db.run(
            "INSERT INTO mapping_publication_history(scope,publication_id,source_journal_id,reference,admitted) VALUES(?,?,?,?,0)",
            [owner, selected.publicationId, sourceJournalId, frozenNext],
          );
        db.run(
          "INSERT INTO mapping_publication_reference(scope,source_journal_id,publication_id) VALUES(?,?,?) ON CONFLICT(scope,source_journal_id) DO UPDATE SET publication_id=excluded.publication_id",
          [owner, sourceJournalId, selected.publicationId],
        );
        const adopted = publicationHistory(selected.publicationId);
        if (
          publicationReference(sourceJournalId) !== frozenNext ||
          adopted?.reference !== frozenNext
        )
          throw new SourceMappingPublicationIntentError("conflict");
        return true;
      });
      if (changed)
        access(() => {
          const saved = publicationHistory(selected.publicationId);
          if (
            publicationReference(sourceJournalId) !== frozenNext ||
            saved?.reference !== frozenNext
          )
            throw new SourceMappingPublicationIntentError("conflict");
        });
      return changed;
    },
    async recordAdmission(scope, referenceValue, receipt) {
      active(scope);
      const frozen = referenceValue,
        parsed = checkSourceMappingPublicationStoredAdmission(scope, frozen, receipt);
      const changed = transaction(() => {
        const saved = publicationHistory(parsed.publicationId);
        if (!saved || saved.abandoned) return false;
        if (saved.reference !== frozen) throw new SourceMappingPublicationIntentError("conflict");
        db.run(
          "UPDATE mapping_publication_history SET admitted=1 WHERE scope=? AND publication_id=? AND reference=? AND admitted=0 AND abandoned=0",
          [owner, parsed.publicationId, frozen],
        );
        if (!publicationHistory(parsed.publicationId)?.admitted)
          throw new SourceMappingPublicationIntentError("conflict");
        return true;
      });
      if (changed)
        access(() => {
          const saved = publicationHistory(parsed.publicationId);
          if (saved?.reference !== frozen || !saved.admitted)
            throw new SourceMappingPublicationIntentError("conflict");
        });
      return changed;
    },
    async retireAbandonedReference(scope, sourceId, expectedReference, receipt) {
      active(scope);
      const selected = checkSourceMappingPublicationStoredReference(
        scope,
        sourceId,
        expectedReference,
      );
      checkSourceMappingPublicationStoredAbandonment(scope, expectedReference, receipt);
      return transaction(() => {
        const saved = publicationHistory(selected.publicationId);
        if (!saved || saved.reference !== expectedReference || saved.admitted) return false;
        const pointer = db.all(
          "SELECT publication_id FROM mapping_publication_reference WHERE scope=? AND source_journal_id=?",
          [owner, sourceId],
        )[0];
        if (!pointer) return saved.abandoned;
        if (pointer.publication_id !== selected.publicationId) return false;
        db.run(
          "UPDATE mapping_publication_history SET abandoned=1 WHERE scope=? AND publication_id=? AND reference=? AND admitted=0 AND abandoned=0",
          [owner, selected.publicationId, expectedReference],
        );
        db.run(
          "DELETE FROM mapping_publication_reference WHERE scope=? AND source_journal_id=? AND publication_id=?",
          [owner, sourceId, selected.publicationId],
        );
        const confirmed = publicationHistory(selected.publicationId);
        if (
          !confirmed?.abandoned ||
          confirmed.admitted ||
          confirmed.reference !== expectedReference ||
          publicationReference(sourceId) !== null
        )
          throw new SourceMappingPublicationIntentError("conflict");
        return true;
      });
    },
    async pageReferences(scope, after, limit) {
      active(scope);
      checkSourceMappingPublicationScope(scope);
      if (limit !== 20) throw new SourceMappingPublicationIntentError("invalid");
      if (after !== null) checkSourceMappingPublicationStorageKey(scope, after);
      return access(() => {
        const rows = db.all(
          `SELECT CASE WHEN typeof(source_journal_id)='text' AND length(CAST(source_journal_id AS BLOB))=36 THEN source_journal_id END source_journal_id FROM mapping_publication_reference WHERE scope=? ${after === null ? "" : "AND source_journal_id>?"} ORDER BY source_journal_id COLLATE BINARY LIMIT 21`,
          after === null ? [owner] : [owner, after],
        );
        const references: string[] = [];
        let cursor = after;
        for (const row of rows) {
          if (typeof row.source_journal_id !== "string")
            throw new SourceMappingPublicationIntentError("invalid");
          const sourceId = checkSourceMappingPublicationStorageKey(scope, row.source_journal_id);
          if (cursor !== null && sourceId <= cursor)
            throw new SourceMappingPublicationIntentError("invalid");
          cursor = sourceId;
          const value = publicationReference(sourceId);
          if (value === null) throw new SourceMappingPublicationIntentError("invalid");
          references.push(value);
        }
        return {
          references: references.slice(0, 20),
          nextCursor:
            references.length > 20
              ? decodeSourceMappingPublicationIntent(references[19]!, scope).sourceJournalId
              : null,
        };
      });
    },
  };
  return {
    storage,
    pending,
    publications,
    async close() {
      // All SQLite IO above is synchronous on this dedicated connection. There is
      // no native async work to outrun: fencing precedes close; an iterator resumed
      // after close fails before its next read. No file/root/page deletion occurs.
      closed = true;
      if (!databaseClosed) {
        call(() => db.close());
        databaseClosed = true;
      }
    },
  };
}
