import { Directory, File, Paths } from "expo-file-system";
import { openDatabaseSync, type SQLiteDatabase } from "expo-sqlite";
import { uuid } from "expo-modules-core";
import {
  ArchiveStoreError,
  type ArchiveStore,
  type ArchiveStoreFactory,
} from "../../../src/core/archive-store.ts";
import type { ArchiveReviewCleanupPort } from "../../../src/core/archive-review-cleanup.ts";
import type { SourceImportRecoveryStore } from "../../../src/core/source-import-recovery.ts";
import {
  createSqlArchiveStore,
  archiveSqlError,
  type ArchiveSqlPort,
} from "./native-archive-sql.ts";
import {
  createSqlSourceImportRecovery,
  nativeSourceImportRecoveryKey,
} from "./native-archive-recovery.ts";
import {
  createSqlArchiveLeases,
  type NativeArchiveCacheKind,
  type NativeArchiveCacheLease,
  type NativeArchiveLeaseFiles,
} from "./native-archive-leases.ts";
export type { NativeArchiveCacheLease } from "./native-archive-leases.ts";

function sqlPort(database: SQLiteDatabase): ArchiveSqlPort {
  let closed = false;
  return {
    exec: (sql) => database.execSync(sql),
    run: (sql, params) => database.runSync(sql, [...params]),
    all: (sql, params) => database.getAllSync<Record<string, unknown>>(sql, [...params]),
    close() {
      if (!closed) {
        database.closeSync();
        closed = true;
      }
    },
  };
}
function ownedFiles(controls: Directory): NativeArchiveLeaseFiles {
  const cache = new Directory(Paths.cache, "senlo-mail-archive-v1"),
    owners = new Directory(controls, "owners");
  owners.create({ intermediates: true, idempotent: true });
  const data = (id: string) => new Directory(cache, id),
    marker = (id: string) => new File(owners, `${id}.sqlite`);
  return {
    create(id) {
      const directory = data(id),
        file = marker(id);
      if (directory.exists || file.exists) throw new ArchiveStoreError("invalid");
      let ownsData = false,
        ownsOwner = false;
      try {
        directory.create({ intermediates: true });
        ownsData = true;
        file.create();
        ownsOwner = true;
        return sqlPort(openDatabaseSync(`${id}.sqlite`, { useNewConnection: true }, owners.uri));
      } catch (error) {
        try {
          if (ownsData && directory.exists) directory.delete();
          if (ownsOwner && file.exists) file.delete();
        } catch {
          throw new ArchiveStoreError("io");
        }
        throw archiveSqlError(error);
      }
    },
    open(id) {
      return marker(id).exists
        ? sqlPort(openDatabaseSync(`${id}.sqlite`, { useNewConnection: true }, owners.uri))
        : null;
    },
    directory: (id) => data(id).uri,
    removeData(id) {
      const directory = data(id);
      if (directory.exists) directory.delete();
    },
    removeOwner(id) {
      // Fixed validated UUID names only; never enumerate or sweep a directory.
      for (const name of [`${id}.sqlite`, `${id}.sqlite-journal`]) {
        const file = new File(owners, name);
        if (file.exists) file.delete();
      }
    },
  };
}
export interface NativeArchiveSession {
  store: ArchiveStoreFactory;
  /** Workflow namespace for source request recovery only. Cache ownership and
   * durable mapping/publication ownership retain the canonical account scope. */
  recoveryKey: string;
  recovery: SourceImportRecoveryStore;
  cleanup: ArchiveReviewCleanupPort;
  reserveCache(
    kind: NativeArchiveCacheKind,
    signal?: AbortSignal,
  ): Promise<NativeArchiveCacheLease>;
  dispose(): Promise<void>;
}
/** Stable scope is separate from live screen authority. Private payloads use
 * registered, exclusively locked cache leases; durable references and ownership
 * records survive cache eviction. Cleanup never enumerates or adopts paths. */
export function createNativeArchiveSession(
  scope: string,
  workflow: "standard" | "mapping" = "standard",
): NativeArchiveSession {
  if (!scope || scope.length > 512) throw new ArchiveStoreError("invalid");
  const recoveryKey = nativeSourceImportRecoveryKey(scope, workflow);
  let durable: ReturnType<typeof createSqlSourceImportRecovery> | undefined,
    managed: ReturnType<typeof createSqlArchiveLeases>;
  try {
    const documents = new Directory(Paths.document, "senlo-source-recovery-v1"),
      controls = new Directory(Paths.document, "senlo-archive-controls-v1");
    documents.create({ intermediates: true, idempotent: true });
    controls.create({ intermediates: true, idempotent: true });
    durable = createSqlSourceImportRecovery(
      sqlPort(openDatabaseSync("recovery.sqlite", { useNewConnection: true }, documents.uri)),
      recoveryKey,
    );
    managed = createSqlArchiveLeases({
      registry: sqlPort(
        openDatabaseSync("registry.sqlite", { useNewConnection: true }, controls.uri),
      ),
      files: ownedFiles(controls),
      scope,
      newId: uuid.v4,
    });
  } catch (error) {
    try {
      durable?.close();
    } catch {
      /* No new transfer was admitted. */
    }
    throw archiveSqlError(error);
  }
  const recovery = durable,
    stores = new Set<ArchiveStore>(),
    allocating = new Set<Promise<ArchiveStore>>();
  let closed = false,
    disposing: Promise<void> | undefined;
  function current(signal?: AbortSignal) {
    if (closed || signal?.aborted) throw new ArchiveStoreError("closed");
  }
  async function make(signal?: AbortSignal): Promise<ArchiveStore> {
    const lease = await managed.reserveCache("index", signal);
    let database: ArchiveSqlPort | undefined,
      transferred = false;
    try {
      current(signal);
      lease.assertCurrent();
      database = sqlPort(
        openDatabaseSync("index.sqlite", { useNewConnection: true }, lease.directory),
      );
      lease.beforeDispose(() => database!.close());
      transferred = true;
      const base = await createSqlArchiveStore(database, {
        signal,
        removeFiles: () => lease.dispose(),
      });
      const store: ArchiveStore = {
        insert(key, bytes) {
          current(signal);
          lease.assertCurrent();
          return base.insert(key, bytes);
        },
        get(key) {
          current(signal);
          lease.assertCurrent();
          return base.get(key);
        },
        page(query) {
          current(signal);
          lease.assertCurrent();
          return base.page(query);
        },
        count(prefix) {
          current(signal);
          lease.assertCurrent();
          return base.count(prefix);
        },
        delete(key) {
          current(signal);
          lease.assertCurrent();
          return base.delete(key);
        },
        async dispose() {
          await base.dispose();
          stores.delete(store);
        },
      };
      stores.add(store);
      if (closed || signal?.aborted) {
        await store.dispose();
        throw new ArchiveStoreError("closed");
      }
      return store;
    } catch (error) {
      if (!transferred) {
        try {
          database?.close();
          await lease.dispose();
        } catch {
          throw new ArchiveStoreError("io");
        }
      }
      throw archiveSqlError(error);
    }
  }
  return {
    recoveryKey,
    recovery: recovery.store,
    cleanup: managed.cleanup,
    reserveCache(kind, signal) {
      current(signal);
      return managed.reserveCache(kind, signal);
    },
    async store(signal) {
      current(signal);
      const pending = make(signal);
      allocating.add(pending);
      try {
        return await pending;
      } catch (error) {
        throw archiveSqlError(error);
      } finally {
        allocating.delete(pending);
      }
    },
    async dispose() {
      closed = true;
      if (disposing) return disposing;
      const attempt = (async () => {
        let failed = false;
        try {
          recovery.close();
        } catch {
          failed = true;
        }
        // Fence leases now, but do not close registry until their handle/share
        // closers have settled. Every returned index also has a session fence.
        const retiring = managed.dispose();
        void retiring.catch(() => {});
        await Promise.allSettled(allocating);
        const results = await Promise.allSettled([...stores].map((store) => store.dispose()));
        try {
          await retiring;
        } catch {
          failed = true;
        }
        if (failed || results.some((result) => result.status === "rejected"))
          throw new ArchiveStoreError("io");
      })();
      disposing = attempt;
      try {
        await attempt;
      } catch (error) {
        if (disposing === attempt) disposing = undefined;
        throw error;
      }
    },
  };
}
