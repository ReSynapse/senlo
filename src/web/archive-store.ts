/** Browser archive indexes live in their own operation-scoped IndexedDB.
 * Never enumerate the mailbox with getAll(); cursor pages have hard byte/count
 * ceilings. Context cancellation closes and deletes this operation only. */
import {
  ARCHIVE_STORE_LIMITS,
  ArchiveStoreError,
  archiveStoreKey,
  archiveStoreValue,
  archiveStoreQuery,
  archiveStorePrefix,
  type ArchiveStore,
  type ArchiveStorePage,
} from "../core/archive-store.ts";
const prefix = "senlo.mail-archive.v2.";
export function browserArchiveStoreName(id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))
    throw new ArchiveStoreError("invalid");
  return prefix + id;
}
function failure(error?: DOMException | null) {
  return new ArchiveStoreError(error?.name === "QuotaExceededError" ? "quota" : "io");
}
function mapped(error: unknown): ArchiveStoreError {
  return error instanceof ArchiveStoreError
    ? error
    : failure(error instanceof DOMException ? error : null);
}
function stored(value: unknown): Blob {
  if (!(value instanceof Blob) || value.size > ARCHIVE_STORE_LIMITS.valueBytes)
    throw new ArchiveStoreError("io");
  return value;
}
export async function createBrowserArchiveStore(
  options: { id?: string; signal?: AbortSignal } = {},
): Promise<ArchiveStore> {
  const id = options.id ?? crypto.randomUUID(),
    signal = options.signal;
  const name = browserArchiveStoreName(id);
  if (signal?.aborted) throw new ArchiveStoreError("closed");
  let created = false;
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    let opening: IDBOpenDBRequest;
    try {
      opening = indexedDB.open(name, 1);
    } catch (error) {
      reject(mapped(error));
      return;
    }
    let refused: ArchiveStoreError | undefined;
    const stop = () => {
      refused = new ArchiveStoreError("closed");
      reject(refused);
    };
    const cleanup = () => {
      if (created) {
        try {
          indexedDB.deleteDatabase(name);
        } catch {
          /* No application data was admitted. */
        }
      }
    };
    signal?.addEventListener("abort", stop, { once: true });
    opening.onupgradeneeded = () => {
      created = true;
      if (refused || signal?.aborted) {
        opening.transaction?.abort();
        return;
      }
      opening.result.createObjectStore("records");
    };
    opening.onerror = () => {
      signal?.removeEventListener("abort", stop);
      cleanup();
      reject(refused ?? failure(opening.error));
    };
    opening.onblocked = () => {
      refused = new ArchiveStoreError("io");
      reject(refused);
    };
    opening.onsuccess = () => {
      signal?.removeEventListener("abort", stop);
      if (!created || refused || signal?.aborted) {
        opening.result.close();
        cleanup();
        reject(refused ?? new ArchiveStoreError(signal?.aborted ? "closed" : "invalid"));
      } else resolve(opening.result);
    };
  });
  let closed = false,
    disposing: Promise<void> | undefined;
  const transactions = new Set<IDBTransaction>();
  function active() {
    if (closed || signal?.aborted) throw new ArchiveStoreError("closed");
  }
  async function readBlob(blob: Blob) {
    try {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      active();
      return bytes;
    } catch (error) {
      active();
      throw mapped(error);
    }
  }
  function transaction<T>(
    mode: IDBTransactionMode,
    operation: (
      store: IDBObjectStore,
      done: (value: T) => void,
      guard: (run: () => void) => () => void,
    ) => void,
  ): Promise<T> {
    active();
    return new Promise((resolve, reject) => {
      const tx = database.transaction("records", mode);
      transactions.add(tx);
      let result: T;
      tx.oncomplete = () => {
        transactions.delete(tx);
        if (closed || signal?.aborted) reject(new ArchiveStoreError("closed"));
        else resolve(result);
      };
      tx.onabort = () => {
        transactions.delete(tx);
        reject(closed || signal?.aborted ? new ArchiveStoreError("closed") : failure(tx.error));
      };
      tx.onerror = () => {};
      try {
        operation(
          tx.objectStore("records"),
          (value) => {
            result = value;
          },
          (run) => () => {
            try {
              run();
            } catch (error) {
              tx.abort();
              reject(mapped(error));
            }
          },
        );
      } catch (error) {
        tx.abort();
        reject(mapped(error));
      }
    });
  }
  async function dispose() {
    if (disposing) return disposing;
    closed = true;
    signal?.removeEventListener("abort", abort);
    for (const tx of transactions) {
      try {
        tx.abort();
      } catch {
        /* Already settled. */
      }
    }
    database.close();
    disposing = new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(failure(request.error));
      request.onblocked = () => reject(new ArchiveStoreError("io"));
    });
    return disposing;
  }
  function abort() {
    void dispose().catch(() => {});
  }
  database.onversionchange = () => {
    closed = true;
    database.close();
  };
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
      const owned = new Blob([new Uint8Array(bytes)]);
      return transaction<boolean>("readwrite", (store, done, guard) => {
        const check = store.count(key);
        check.onsuccess = guard(() => {
          if (check.result) {
            done(false);
            return;
          }
          store.add(owned, key);
          done(true);
        });
      });
    },
    async get(key) {
      active();
      archiveStoreKey(key);
      const value = await transaction<Blob | null>("readonly", (store, done, guard) => {
        const read = store.get(key);
        read.onsuccess = guard(() => done(read.result === undefined ? null : stored(read.result)));
      });
      if (value === null) {
        active();
        return null;
      }
      const bytes = await readBlob(value);
      active();
      return bytes;
    },
    async count(key = "") {
      active();
      archiveStorePrefix(key);
      return transaction<number>("readonly", (store, done) => {
        const read = store.count(IDBKeyRange.bound(key, key + "\x7f", false, true));
        read.onsuccess = () => done(read.result);
      });
    },
    async delete(key) {
      active();
      archiveStoreKey(key);
      return transaction<void>("readwrite", (store, done) => {
        store.delete(key);
        done();
      });
    },
    async page(query) {
      active();
      const { prefix: lower, upper, after, limit } = archiveStoreQuery(query);
      const page = await transaction<{
        records: { key: string; blob: Blob }[];
        nextCursor: string | null;
      }>("readonly", (store, done, guard) => {
        const records: { key: string; blob: Blob }[] = [];
        let size = 0;
        const request = store.openCursor(
          IDBKeyRange.bound(after || lower, upper, Boolean(after), true),
        );
        request.onsuccess = guard(() => {
          const cursor = request.result;
          if (!cursor) {
            done({ records, nextCursor: null });
            return;
          }
          archiveStoreKey(String(cursor.key));
          const blob = stored(cursor.value);
          if (records.length === limit || size + blob.size > ARCHIVE_STORE_LIMITS.pageBytes) {
            done({ records, nextCursor: records.at(-1)!.key });
            return;
          }
          records.push({ key: String(cursor.key), blob });
          size += blob.size;
          cursor.continue();
        });
      });
      const records = await Promise.all(
        page.records.map(async (record) => ({
          key: record.key,
          bytes: await readBlob(record.blob),
        })),
      );
      active();
      return { records, nextCursor: page.nextCursor } satisfies ArchiveStorePage;
    },
    dispose,
  };
}
