/** Private metadata registry + live-operation locks. Cleanup never opens source
 * indexes, enumerates all databases, or guesses ownership of older stores. */
import { z } from "zod";
import { archiveSha256 } from "../core/archive-hash.ts";
import { utf16Bytes } from "../core/archive-metadata.ts";
import { ArchiveStoreError, type ArchiveStore } from "../core/archive-store.ts";
import {
  ARCHIVE_REVIEW_CLEANUP_PAGE,
  type ArchiveReviewCleanupPage,
  type ArchiveReviewCleanupPort,
} from "../core/archive-review-cleanup.ts";
import { browserArchiveStoreName, createBrowserArchiveStore } from "./archive-store.ts";

const registry = "senlo.mail-archive.review-registry.v1",
  table = "reviews";
const recordSchema = z
  .object({
    id: z.uuid(),
    scope: z.string().regex(/^[a-f0-9]{64}$/),
    token: z.uuid(),
    state: z.enum(["reserved", "admitted"]),
  })
  .strict();
type Record = z.output<typeof recordSchema>;
const lockName = (id: string) => "senlo.archive-review:" + id;
function check(signal?: AbortSignal) {
  if (signal?.aborted) throw new ArchiveStoreError("closed");
}
function mapped(error: unknown) {
  return error instanceof ArchiveStoreError
    ? error
    : new ArchiveStoreError(
        error instanceof DOMException && error.name === "QuotaExceededError" ? "quota" : "io",
      );
}
function scopeHash(scope: string) {
  if (!scope || scope.length > 512) throw new ArchiveStoreError("invalid");
  return archiveSha256(utf16Bytes(scope));
}
function parse(value: unknown) {
  const record = recordSchema.parse(value);
  browserArchiveStoreName(record.id);
  return record;
}
async function open(signal?: AbortSignal) {
  check(signal);
  return new Promise<IDBDatabase>((resolve, reject) => {
    let refused = false;
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(registry, 1);
    } catch (error) {
      reject(mapped(error));
      return;
    }
    const abort = () => {
      refused = true;
      reject(new ArchiveStoreError("closed"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    request.onupgradeneeded = () => {
      if (refused || signal?.aborted) {
        request.transaction?.abort();
        return;
      }
      const store = request.result.createObjectStore(table, { keyPath: "id" });
      store.createIndex("scope-id", ["scope", "id"], { unique: true });
    };
    request.onsuccess = () => {
      signal?.removeEventListener("abort", abort);
      const database = request.result;
      database.onversionchange = () => database.close();
      if (refused || signal?.aborted) {
        database.close();
        reject(new ArchiveStoreError("closed"));
      } else resolve(database);
    };
    request.onerror = () => {
      signal?.removeEventListener("abort", abort);
      reject(mapped(request.error));
    };
    request.onblocked = () => {
      refused = true;
      reject(new ArchiveStoreError("io"));
    };
  });
}
async function transaction<T>(
  mode: IDBTransactionMode,
  operation: (
    store: IDBObjectStore,
    done: (value: T) => void,
    guard: (run: () => void) => () => void,
  ) => void,
  signal?: AbortSignal,
) {
  const database = await open(signal);
  try {
    check(signal);
    return await new Promise<T>((resolve, reject) => {
      const tx = database.transaction(table, mode);
      let result: T;
      const abort = () => {
        try {
          tx.abort();
        } catch {
          /* Already settled. */
        }
      };
      signal?.addEventListener("abort", abort, { once: true });
      const finish = () => signal?.removeEventListener("abort", abort);
      tx.oncomplete = () => {
        finish();
        if (signal?.aborted) reject(new ArchiveStoreError("closed"));
        else resolve(result);
      };
      tx.onabort = () => {
        finish();
        reject(signal?.aborted ? new ArchiveStoreError("closed") : mapped(tx.error));
      };
      tx.onerror = () => {};
      const guard = (run: () => void) => () => {
        try {
          check(signal);
          run();
        } catch (error) {
          abort();
          reject(mapped(error));
        }
      };
      try {
        operation(
          tx.objectStore(table),
          (value) => {
            result = value;
          },
          guard,
        );
      } catch (error) {
        abort();
        reject(mapped(error));
      }
      if (signal?.aborted) abort();
    });
  } catch (error) {
    throw mapped(error);
  } finally {
    database.close();
  }
}
const matches = (a: Record, b: Record) =>
  a.id === b.id && a.scope === b.scope && a.token === b.token;
async function remove(record: Record) {
  return transaction<boolean>("readwrite", (store, done, guard) => {
    const request = store.get(record.id);
    request.onsuccess = guard(() => {
      if (request.result === undefined || !matches(parse(request.result), record)) {
        done(false);
        return;
      }
      store.delete(record.id);
      done(true);
    });
  });
}
async function deleteIndex(id: string) {
  return new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(browserArchiveStoreName(id));
    request.onsuccess = () => resolve();
    request.onerror = () => reject(mapped(request.error));
    request.onblocked = () => reject(new ArchiveStoreError("io"));
  });
}
async function acquire(id: string, signal?: AbortSignal) {
  check(signal);
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let acquired!: () => void, failed!: (error: unknown) => void;
  const ready = new Promise<void>((resolve, reject) => {
    acquired = resolve;
    failed = reject;
  });
  // ifAvailable and signal cannot be combined by the Web Locks contract.
  const released = navigator.locks.request(lockName(id), { ifAvailable: true }, async (lock) => {
    if (!lock) {
      failed(new ArchiveStoreError("invalid"));
      return;
    }
    if (signal?.aborted) {
      failed(new ArchiveStoreError("closed"));
      return;
    }
    acquired();
    await hold;
  });
  void released.catch((error) => failed(mapped(error)));
  await ready;
  return async () => {
    release();
    await released;
  };
}
export function archiveReviewStorageSupported() {
  try {
    return (
      typeof indexedDB !== "undefined" &&
      typeof navigator !== "undefined" &&
      typeof navigator.locks?.request === "function"
    );
  } catch {
    return false;
  }
}
export async function createManagedBrowserArchiveStore(options: {
  scope: string;
  signal?: AbortSignal;
  id?: string;
}): Promise<ArchiveStore> {
  if (!archiveReviewStorageSupported()) throw new ArchiveStoreError("io");
  const id = options.id ?? crypto.randomUUID();
  browserArchiveStoreName(id);
  const record = parse({
    id,
    scope: scopeHash(options.scope),
    token: crypto.randomUUID(),
    state: "reserved",
  });
  const release = await acquire(id, options.signal);
  let store: ArchiveStore | undefined,
    reserved = false,
    disposing: Promise<void> | undefined;
  try {
    check(options.signal);
    await transaction<void>("readwrite", (rows, done) => {
      rows.add(record);
      done();
    });
    reserved = true;
    check(options.signal);
    // The base factory refuses pre-existing databases and returns only a new one.
    store = await createBrowserArchiveStore({ id, signal: options.signal });
    await transaction<void>("readwrite", (rows, done, guard) => {
      const request = rows.get(id);
      request.onsuccess = guard(() => {
        if (request.result === undefined || !matches(parse(request.result), record))
          throw new ArchiveStoreError("io");
        rows.put({ ...record, state: "admitted" });
        done();
      });
    });
    check(options.signal);
    const owned = store;
    async function dispose() {
      if (disposing) return disposing;
      options.signal?.removeEventListener("abort", abort);
      disposing = (async () => {
        try {
          await owned.dispose();
          await remove(record);
        } finally {
          await release();
        }
      })();
      return disposing;
    }
    function abort() {
      void dispose().catch(() => {});
    }
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) {
      await dispose();
      throw new ArchiveStoreError("closed");
    }
    return { ...owned, dispose };
  } catch (error) {
    try {
      // No caller received the store, so no private records were admitted. A
      // colliding pre-existing database must never be deleted by this failure.
      if (store) await store.dispose();
      if (reserved) await remove(record);
    } catch {
      /* Keep the registry entry for a later bounded check. */
    }
    await release();
    throw mapped(error);
  }
}
export async function cleanupBrowserArchiveReviews(
  scope: string,
  options: {
    after?: string;
    signal?: AbortSignal;
  } = {},
): Promise<ArchiveReviewCleanupPage> {
  if (!archiveReviewStorageSupported()) throw new ArchiveStoreError("io");
  const owner = scopeHash(scope),
    signal = options.signal;
  if (options.after) browserArchiveStoreName(options.after);
  check(signal);
  const candidates = await transaction<Record[]>(
    "readonly",
    (store, done, guard) => {
      const rows: Record[] = [];
      const request = store
        .index("scope-id")
        .openCursor(
          IDBKeyRange.bound([owner, options.after ?? ""], [owner, "\uffff"], !!options.after),
        );
      request.onsuccess = guard(() => {
        const cursor = request.result;
        if (!cursor || rows.length === ARCHIVE_REVIEW_CLEANUP_PAGE + 1) {
          done(rows);
          return;
        }
        const row = parse(cursor.value);
        if (row.scope !== owner) throw new ArchiveStoreError("io");
        rows.push(row);
        if (rows.length === ARCHIVE_REVIEW_CLEANUP_PAGE + 1) done(rows);
        else cursor.continue();
      });
    },
    signal,
  );
  const more = candidates.length > ARCHIVE_REVIEW_CLEANUP_PAGE,
    rows = candidates.slice(0, ARCHIVE_REVIEW_CLEANUP_PAGE),
    result: ArchiveReviewCleanupPage = {
      removed: 0,
      inUse: 0,
      kept: 0,
      failed: 0,
      nextCursor: more ? rows.at(-1)!.id : null,
    };
  for (const row of rows) {
    check(signal);
    try {
      const outcome = await navigator.locks.request(
        lockName(row.id),
        { ifAvailable: true },
        async (lock) => {
          check(signal);
          if (!lock) return "inUse" as const;
          const current = await transaction<Record | null>(
            "readonly",
            (store, done, guard) => {
              const request = store.get(row.id);
              request.onsuccess = guard(() =>
                done(request.result === undefined ? null : parse(request.result)),
              );
            },
            signal,
          );
          if (!current || !matches(current, row)) return "kept" as const;
          check(signal);
          if (current.state === "reserved") {
            await remove(current);
            return "kept" as const; // Registration alone does not prove database ownership.
          }
          await deleteIndex(current.id);
          await remove(current);
          return "removed" as const;
        },
      );
      result[outcome]++;
    } catch (error) {
      check(signal);
      if (error instanceof ArchiveStoreError && error.code === "closed") throw error;
      result.failed++;
    }
  }
  check(signal);
  return result;
}
export const browserArchiveReviewCleanup: ArchiveReviewCleanupPort = {
  supported: archiveReviewStorageSupported,
  cleanup: cleanupBrowserArchiveReviews,
};
