/** Durable local declarations, not source/publication authority.
 * Closing aborts this connection only. OS eviction remains possible; missing
 * pages fail closed. Temporary archive cleanup must never own this database. */
import { z } from "zod";
import {
  IMPORT_MAPPING_LIMITS,
  importMappingSource,
  type ImportMappingSource,
} from "../../core/contracts/import-mapping.ts";
import {
  decodeImportMappingPage,
  decodeImportMappingRoot,
  encodeImportMappingRoot,
  hashImportMappingRoot,
} from "../../core/import-mapping-manifest.ts";
import {
  decodeImportMappingRecovery,
  ImportMappingDraftError,
  type ImportMappingDraftStorage,
  type ImportMappingDraftHeader,
  type ImportMappingStream,
} from "../../core/import-mapping-draft.ts";

import {
  decodeImportMappingPending,
  type ImportMappingPendingStore,
} from "../../core/import-mapping-pending.ts";

import {
  type SourceMappingPublicationStorage,
  type SourceMappingPublicationHistory,
  checkSourceMappingPublicationStorageKey,
  checkSourceMappingPublicationStoredReference,
  checkSourceMappingPublicationStoredAdmission,
  checkSourceMappingPublicationStoredAbandonment,
} from "../../core/source-mapping-publication-storage.ts";
import {
  decodeSourceMappingPublicationIntent,
  SourceMappingPublicationIntentError,
} from "../../core/source-mapping-publication-intent.ts";

export const BROWSER_IMPORT_MAPPING_DATABASE = "senlo.import-mapping-drafts.v1";
export class BrowserImportMappingStorageError extends Error {
  constructor(readonly code: "invalid" | "closed" | "quota" | "io") {
    super(
      "Saved import mapping storage " +
        (code === "closed"
          ? "is closed."
          : code === "quota"
            ? "has insufficient space."
            : "is unavailable or invalid."),
    );
    this.name = "BrowserImportMappingStorageError";
  }
}
const scopeSchema = z.string().min(1).max(512),
  idSchema = z.uuid();
const count = z
  .number()
  .int()
  .nonnegative()
  .safe()
  .max(IMPORT_MAPPING_LIMITS.logicalBytes)
  .refine((value) => !Object.is(value, -0));
const draftSchema = z
  .object({
    scope: scopeSchema,
    id: idSchema,
    source: importMappingSource,
    revision: count,
    bytes: count,
    rootBytes: z.instanceof(Uint8Array).nullable(),
  })
  .strict();
type Draft = z.output<typeof draftSchema>;
const stores = [
  "drafts",
  "pages",
  "references",
  "retired",
  "pending",
  "publication-current",
  "publication-history",
] as const;
function failure(error: unknown): Error {
  if (
    error instanceof BrowserImportMappingStorageError ||
    error instanceof ImportMappingDraftError ||
    error instanceof SourceMappingPublicationIntentError
  )
    return error;
  return new BrowserImportMappingStorageError(
    error instanceof DOMException && error.name === "QuotaExceededError" ? "quota" : "io",
  );
}
function invalid(): never {
  throw new BrowserImportMappingStorageError("invalid");
}
function sourceEqual(a: ImportMappingSource, b: ImportMappingSource) {
  return a.kind === b.kind && a.rootSha256 === b.rootSha256;
}
function bytesEqual(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
function draft(value: unknown): Draft | null {
  if (value === undefined) return null;
  const parsed = draftSchema.safeParse(value);
  if (!parsed.success) invalid();
  const row = parsed.data;
  if (row.rootBytes !== null) {
    if (row.rootBytes.length > IMPORT_MAPPING_LIMITS.rootBytes) invalid();
    const root = decodeImportMappingRoot(row.rootBytes);
    if (
      !sourceEqual(root.source, row.source) ||
      !bytesEqual(encodeImportMappingRoot(root), row.rootBytes)
    )
      invalid();
  }
  return { ...row, source: { ...row.source }, rootBytes: row.rootBytes?.slice() ?? null };
}
function scoped(scope: string, id?: string) {
  scopeSchema.parse(scope);
  if (id !== undefined) idSchema.parse(id);
}
function streamName(stream: ImportMappingStream) {
  if (stream !== "catalog" && stream !== "rules") invalid();
}
function indexNumber(index: number) {
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    Object.is(index, -0) ||
    index > IMPORT_MAPPING_LIMITS.logicalBytes
  )
    invalid();
}
function pageRange(scope: string, id: string) {
  return IDBKeyRange.bound([scope, id], [scope, id, "\uffff"], false, true);
}
function reference(value: unknown, scope: string): string | null {
  if (value === undefined) return null;
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 2 ||
    !("scope" in value) ||
    value.scope !== scope ||
    !("value" in value) ||
    typeof value.value !== "string"
  )
    invalid();
  decodeImportMappingRecovery(value.value, scope);
  return value.value;
}
function marker(value: unknown, scope: string, id: string) {
  if (value === undefined) return false;
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 2 ||
    !("scope" in value) ||
    value.scope !== scope ||
    !("id" in value) ||
    value.id !== id
  )
    invalid();
  return true;
}
function pendingReference(value: unknown, scope: string): string | null {
  if (value === undefined) return null;
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 2 ||
    !("scope" in value) ||
    value.scope !== scope ||
    !("value" in value) ||
    typeof value.value !== "string"
  )
    invalid();
  decodeImportMappingPending(value.value, scope);
  return value.value;
}
export interface BrowserImportMappingDraftStorage
  extends ImportMappingDraftStorage, ImportMappingPendingStore {
  publications: SourceMappingPublicationStorage;
  /** Immediately fences new operations; drains/aborts owned transactions. No deletion. */
  close(): Promise<void>;
}
export async function createBrowserImportMappingDraftStorage(
  options: { signal?: AbortSignal } = {},
): Promise<BrowserImportMappingDraftStorage> {
  const signal = options.signal;
  if (signal?.aborted) throw new BrowserImportMappingStorageError("closed");
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    let refused = false,
      request: IDBOpenDBRequest;
    const stop = () => {
      refused = true;
      reject(new BrowserImportMappingStorageError("closed"));
    };
    signal?.addEventListener("abort", stop, { once: true });
    try {
      request = indexedDB.open(BROWSER_IMPORT_MAPPING_DATABASE, 4);
    } catch (error) {
      signal?.removeEventListener("abort", stop);
      reject(failure(error));
      return;
    }
    request.onblocked = () => {
      refused = true;
      reject(new BrowserImportMappingStorageError("io"));
    };
    request.onupgradeneeded = (event) => {
      if (
        refused ||
        signal?.aborted ||
        (event.oldVersion !== 0 &&
          event.oldVersion !== 1 &&
          event.oldVersion !== 2 &&
          event.oldVersion !== 3)
      ) {
        request.transaction?.abort();
        return;
      }
      const db = request.result;
      if (event.oldVersion === 0) {
        db.createObjectStore("drafts", { keyPath: ["scope", "id"] });
        db.createObjectStore("pages", { keyPath: ["scope", "id", "stream", "index"] });
        db.createObjectStore("references", { keyPath: "scope" });
        db.createObjectStore("retired", { keyPath: ["scope", "id"] });
      }
      if (event.oldVersion < 2) db.createObjectStore("pending", { keyPath: "scope" });
      if (event.oldVersion < 3) {
        db.createObjectStore("publication-current", { keyPath: ["scope", "sourceJournalId"] });
        db.createObjectStore("publication-history", { keyPath: ["scope", "publicationId"] });
      }
    };
    request.onerror = () => {
      signal?.removeEventListener("abort", stop);
      reject(failure(request.error));
    };
    request.onsuccess = () => {
      signal?.removeEventListener("abort", stop);
      const db = request.result;
      if (refused || signal?.aborted) {
        db.close();
        reject(new BrowserImportMappingStorageError("closed"));
        return;
      }
      try {
        if (
          db.objectStoreNames.length !== stores.length ||
          stores.some((name) => !db.objectStoreNames.contains(name))
        )
          invalid();
        const tx = db.transaction([...stores], "readonly");
        const keys = [
          ["scope", "id"],
          ["scope", "id", "stream", "index"],
          "scope",
          ["scope", "id"],
          "scope",
          ["scope", "sourceJournalId"],
          ["scope", "publicationId"],
        ];
        stores.forEach((name, i) => {
          const store = tx.objectStore(name);
          if (
            JSON.stringify(store.keyPath) !== JSON.stringify(keys[i]) ||
            store.autoIncrement ||
            store.indexNames.length !== 0
          )
            invalid();
        });
        tx.oncomplete = () => {
          if (signal?.aborted) {
            db.close();
            reject(new BrowserImportMappingStorageError("closed"));
          } else resolve(db);
        };
        tx.onabort = () => {
          db.close();
          reject(failure(tx.error));
        };
      } catch (error) {
        db.close();
        reject(failure(error));
      }
    };
  });
  let closed = false,
    closing: Promise<void> | undefined;
  const pending = new Map<IDBTransaction, Promise<void>>();
  function active() {
    if (closed || signal?.aborted) throw new BrowserImportMappingStorageError("closed");
  }
  function run<T>(
    mode: IDBTransactionMode,
    names: readonly (typeof stores)[number][],
    work: (
      tx: IDBTransaction,
      done: (value: T) => void,
      guard: (action: () => void) => () => void,
    ) => void,
  ): Promise<T> {
    active();
    return new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = database.transaction([...names], mode, { durability: "strict" });
      } catch (error) {
        reject(failure(error));
        return;
      }
      let value: T,
        supplied = false,
        reason: Error | undefined,
        settle!: () => void;
      const completed = new Promise<void>((finish) => {
        settle = finish;
      });
      pending.set(tx, completed);
      function release() {
        pending.delete(tx);
        settle();
      }
      function fail(error: unknown) {
        reason ??= failure(error);
        try {
          tx.abort();
        } catch {
          /* Already committed/aborted; terminal handler owns result. */
        }
      }
      tx.oncomplete = () => {
        release();
        if (closed || signal?.aborted) reject(new BrowserImportMappingStorageError("closed"));
        else if (!supplied) reject(new BrowserImportMappingStorageError("io"));
        else resolve(value!);
      };
      tx.onabort = () => {
        release();
        reject(
          closed || signal?.aborted
            ? new BrowserImportMappingStorageError("closed")
            : (reason ?? failure(tx.error)),
        );
      };
      tx.onerror = (event) => {
        const request = event.target as IDBRequest;
        reason ??= failure(request.error ?? tx.error);
        // Never preventDefault: failed writes must abort the whole transaction.
      };
      const guard = (action: () => void) => () => {
        try {
          active();
          action();
        } catch (error) {
          fail(error);
        }
      };
      try {
        work(
          tx,
          (result) => {
            supplied = true;
            value = result;
          },
          guard,
        );
      } catch (error) {
        fail(error);
      }
    });
  }
  function close(): Promise<void> {
    if (closing) return closing;
    closed = true;
    signal?.removeEventListener("abort", abort);
    const waiting = [...pending.values()];
    for (const tx of pending.keys()) {
      try {
        tx.abort();
      } catch {
        /* Terminal event still drains. */
      }
    }
    database.close();
    closing = Promise.all(waiting).then(() => {});
    return closing;
  }
  function abort() {
    void close().catch(() => {});
  }
  database.onversionchange = abort;
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) {
    await close();
    throw new BrowserImportMappingStorageError("closed");
  }

  function publicationHistory(
    value: unknown,
    scope: string,
    publicationId: string,
  ): SourceMappingPublicationHistory | null {
    if (value === undefined) return null;
    const row = z
      .object({
        scope: scopeSchema,
        publicationId: idSchema,
        reference: z.string(),
        admitted: z.boolean(),
        abandoned: z.boolean().default(false),
      })
      .strict()
      .parse(value);
    if (row.scope !== scope || row.publicationId !== publicationId) invalid();
    const binding = decodeSourceMappingPublicationIntent(row.reference, scope);
    if (binding.publicationId !== publicationId || (row.admitted && row.abandoned)) invalid();
    return { reference: row.reference, admitted: row.admitted, abandoned: row.abandoned };
  }
  function publicationPointer(value: unknown, scope: string, sourceId: string): string | null {
    if (value === undefined) return null;
    const row = z
      .object({ scope: scopeSchema, sourceJournalId: idSchema, reference: z.string() })
      .strict()
      .parse(value);
    if (row.scope !== scope || row.sourceJournalId !== sourceId) invalid();
    checkSourceMappingPublicationStoredReference(scope, sourceId, row.reference);
    return row.reference;
  }
  type Guard = (action: () => void) => () => void;
  function readPublication(
    tx: IDBTransaction,
    scope: string,
    sourceId: string,
    done: (value: { reference: string; history: SourceMappingPublicationHistory } | null) => void,
    guard: Guard,
  ) {
    const request = tx.objectStore("publication-current").get([scope, sourceId]);
    request.onsuccess = guard(() => {
      const reference = publicationPointer(request.result, scope, sourceId);
      if (reference === null) {
        done(null);
        return;
      }
      const binding = decodeSourceMappingPublicationIntent(reference, scope),
        history = tx.objectStore("publication-history").get([scope, binding.publicationId]);
      history.onsuccess = guard(() => {
        const row = publicationHistory(history.result, scope, binding.publicationId);
        if (!row || row.reference !== reference || row.abandoned) invalid();
        done({ reference, history: row });
      });
    });
  }
  const publications: SourceMappingPublicationStorage = {
    async readReference(scope, sourceId) {
      active();
      checkSourceMappingPublicationStorageKey(scope, sourceId);
      return run<string | null>(
        "readonly",
        ["publication-current", "publication-history"],
        (tx, done, guard) => {
          readPublication(tx, scope, sourceId, (row) => done(row?.reference ?? null), guard);
        },
      );
    },
    async readHistory(scope, publicationId) {
      active();
      checkSourceMappingPublicationStorageKey(scope, publicationId);
      return run<SourceMappingPublicationHistory | null>(
        "readonly",
        ["publication-history"],
        (tx, done, guard) => {
          const request = tx.objectStore("publication-history").get([scope, publicationId]);
          request.onsuccess = guard(() =>
            done(publicationHistory(request.result, scope, publicationId)),
          );
        },
      );
    },
    async compareExchangeReference(scope, sourceId, expected, next) {
      active();
      const binding = checkSourceMappingPublicationStoredReference(scope, sourceId, next);
      if (expected !== null)
        checkSourceMappingPublicationStoredReference(scope, sourceId, expected);
      return run<boolean>(
        "readwrite",
        ["publication-current", "publication-history"],
        (tx, done, guard) => {
          readPublication(
            tx,
            scope,
            sourceId,
            (current) => {
              if (
                (current?.reference ?? null) !== expected ||
                (current !== null && current.reference !== next && !current.history.admitted)
              ) {
                done(false);
                return;
              }
              const request = tx
                .objectStore("publication-history")
                .get([scope, binding.publicationId]);
              request.onsuccess = guard(() => {
                const history = publicationHistory(request.result, scope, binding.publicationId);
                if (history !== null && (history.reference !== next || history.abandoned)) {
                  done(false);
                  return;
                }
                if (history === null)
                  tx.objectStore("publication-history").add({
                    scope,
                    publicationId: binding.publicationId,
                    reference: next,
                    admitted: false,
                    abandoned: false,
                  });
                tx.objectStore("publication-current").put({
                  scope,
                  sourceJournalId: sourceId,
                  reference: next,
                });
                done(true);
              });
            },
            guard,
          );
        },
      );
    },
    async recordAdmission(scope, reference, value) {
      active();
      const receipt = checkSourceMappingPublicationStoredAdmission(scope, reference, value),
        binding = decodeSourceMappingPublicationIntent(reference, scope);
      return run<boolean>("readwrite", ["publication-history"], (tx, done, guard) => {
        const request = tx.objectStore("publication-history").get([scope, receipt.publicationId]);
        request.onsuccess = guard(() => {
          const history = publicationHistory(request.result, scope, binding.publicationId);
          if (history === null || history.reference !== reference || history.abandoned) {
            done(false);
            return;
          }
          if (!history.admitted)
            tx.objectStore("publication-history").put({
              scope,
              publicationId: binding.publicationId,
              reference,
              admitted: true,
              abandoned: false,
            });
          done(true);
        });
      });
    },
    async retireAbandonedReference(scope, sourceId, expectedReference, value) {
      active();
      const binding = checkSourceMappingPublicationStoredReference(
        scope,
        sourceId,
        expectedReference,
      );
      checkSourceMappingPublicationStoredAbandonment(scope, expectedReference, value);
      return run<boolean>(
        "readwrite",
        ["publication-current", "publication-history"],
        (tx, done, guard) => {
          const request = tx.objectStore("publication-history").get([scope, binding.publicationId]);
          request.onsuccess = guard(() => {
            const history = publicationHistory(request.result, scope, binding.publicationId);
            if (!history || history.reference !== expectedReference || history.admitted) {
              done(false);
              return;
            }
            const pointer = tx.objectStore("publication-current").get([scope, sourceId]);
            pointer.onsuccess = guard(() => {
              const current = publicationPointer(pointer.result, scope, sourceId);
              if (current !== expectedReference) {
                done(current === null && history.abandoned);
                return;
              }
              tx.objectStore("publication-history").put({
                scope,
                publicationId: binding.publicationId,
                reference: expectedReference,
                admitted: false,
                abandoned: true,
              });
              tx.objectStore("publication-current").delete([scope, sourceId]);
              done(true);
            });
          });
        },
      );
    },
    async pageReferences(scope, after, limit) {
      active();
      checkSourceMappingPublicationStorageKey(
        scope,
        after ?? "00000000-0000-4000-8000-000000000000",
      );
      if (limit !== 20) invalid();
      return run<{ references: string[]; nextCursor: string | null }>(
        "readonly",
        ["publication-current", "publication-history"],
        (tx, done, guard) => {
          const references: string[] = [],
            sources: string[] = [],
            request = tx
              .objectStore("publication-current")
              .openCursor(
                IDBKeyRange.bound([scope, after ?? ""], [scope, "\uffff"], after !== null, false),
              );
          request.onsuccess = guard(() => {
            const cursor = request.result;
            if (!cursor) {
              done({ references, nextCursor: null });
              return;
            }
            if (
              !Array.isArray(cursor.key) ||
              cursor.key.length !== 2 ||
              cursor.key[0] !== scope ||
              typeof cursor.key[1] !== "string"
            )
              invalid();
            const sourceId = checkSourceMappingPublicationStorageKey(scope, cursor.key[1]),
              reference = publicationPointer(cursor.value, scope, sourceId);
            if (reference === null) invalid();
            const binding = decodeSourceMappingPublicationIntent(reference, scope),
              lookup = tx.objectStore("publication-history").get([scope, binding.publicationId]);
            lookup.onsuccess = guard(() => {
              const history = publicationHistory(lookup.result, scope, binding.publicationId);
              if (!history || history.reference !== reference || history.abandoned) invalid();
              if (references.length === limit) {
                done({ references, nextCursor: sources.at(-1)! });
                return;
              }
              references.push(reference);
              sources.push(sourceId);
              cursor.continue();
            });
          });
        },
      );
    },
  };

  const api: BrowserImportMappingDraftStorage = {
    async begin(scope, id, binding) {
      active();
      scoped(scope, id);
      const source = importMappingSource.parse(binding);
      return run<void>("readwrite", ["drafts", "retired"], (tx, done, guard) => {
        const retired = tx.objectStore("retired").get([scope, id]);
        retired.onsuccess = guard(() => {
          if (marker(retired.result, scope, id)) throw new ImportMappingDraftError("conflict");
          const check = tx.objectStore("drafts").get([scope, id]);
          check.onsuccess = guard(() => {
            const old = draft(check.result);
            if (old) {
              if (old.scope !== scope || old.id !== id || !sourceEqual(old.source, source))
                throw new ImportMappingDraftError("conflict");
            } else
              tx.objectStore("drafts").add({
                scope,
                id,
                source,
                revision: 0,
                bytes: 0,
                rootBytes: null,
              });
            done();
          });
        });
      });
    },
    async insertPage(scope, id, stream, index, input) {
      active();
      scoped(scope, id);
      streamName(stream);
      indexNumber(index);
      if (!(input instanceof Uint8Array) || input.length > IMPORT_MAPPING_LIMITS.pageBytes)
        invalid();
      const bytes = input.slice(),
        parsed = decodeImportMappingPage(bytes);
      if (parsed.stream !== stream || parsed.index !== index) invalid();
      return run<void>("readwrite", ["drafts", "pages", "retired"], (tx, done, guard) => {
        const retired = tx.objectStore("retired").get([scope, id]);
        retired.onsuccess = guard(() => {
          if (marker(retired.result, scope, id)) throw new ImportMappingDraftError("conflict");
          const header = tx.objectStore("drafts").get([scope, id]);
          header.onsuccess = guard(() => {
            const row = draft(header.result);
            if (!row) throw new ImportMappingDraftError("missing");
            const old = tx.objectStore("pages").get([scope, id, stream, index]);
            old.onsuccess = guard(() => {
              if (old.result !== undefined) {
                const previous = old.result;
                if (!(previous.bytes instanceof Uint8Array) || !bytesEqual(previous.bytes, bytes))
                  throw new ImportMappingDraftError("conflict");
                done();
                return;
              }
              if (row.rootBytes !== null) throw new ImportMappingDraftError("conflict");
              if (
                row.bytes + bytes.length > IMPORT_MAPPING_LIMITS.logicalBytes ||
                row.revision >= IMPORT_MAPPING_LIMITS.logicalBytes
              )
                invalid();
              tx.objectStore("pages").add({ scope, id, stream, index, bytes });
              tx.objectStore("drafts").put({
                ...row,
                revision: row.revision + 1,
                bytes: row.bytes + bytes.length,
              });
              done();
            });
          });
        });
      });
    },
    async readHeader(scope, id): Promise<ImportMappingDraftHeader | null> {
      active();
      scoped(scope, id);
      return run("readonly", ["drafts"], (tx, done, guard) => {
        const read = tx.objectStore("drafts").get([scope, id]);
        read.onsuccess = guard(() => {
          const row = draft(read.result);
          if (row && (row.scope !== scope || row.id !== id)) invalid();
          done(
            row
              ? {
                  source: { ...row.source },
                  revision: row.revision,
                  rootBytes: row.rootBytes?.slice() ?? null,
                }
              : null,
          );
        });
      });
    },
    async *pages(scope, id, stream) {
      active();
      scoped(scope, id);
      streamName(stream);
      let after = -1;
      for (;;) {
        active();
        const row = await run<{ index: number; bytes: Uint8Array } | null>(
          "readonly",
          ["drafts", "pages"],
          (tx, done, guard) => {
            const header = tx.objectStore("drafts").get([scope, id]);
            header.onsuccess = guard(() => {
              if (!draft(header.result)) throw new ImportMappingDraftError("missing");
              const range = IDBKeyRange.bound(
                [scope, id, stream, after],
                [scope, id, stream, IMPORT_MAPPING_LIMITS.logicalBytes],
                true,
                false,
              );
              const cursor = tx.objectStore("pages").openCursor(range);
              cursor.onsuccess = guard(() => {
                const item = cursor.result;
                if (!item) {
                  done(null);
                  return;
                }
                const value = item.value;
                if (
                  !value ||
                  value.scope !== scope ||
                  value.id !== id ||
                  value.stream !== stream ||
                  !(value.bytes instanceof Uint8Array)
                )
                  invalid();
                indexNumber(value.index);
                if (value.bytes.length > IMPORT_MAPPING_LIMITS.pageBytes) invalid();
                const decoded = decodeImportMappingPage(value.bytes);
                if (decoded.stream !== stream || decoded.index !== value.index) invalid();
                done({ index: value.index, bytes: value.bytes.slice() });
                // One page only. No cursor.continue(), getAll(), or page collection.
              });
            });
          },
        );
        active();
        if (!row) return;
        after = row.index;
        yield row.bytes;
      }
    },
    async seal(scope, id, revision, input) {
      active();
      scoped(scope, id);
      indexNumber(revision);
      if (!(input instanceof Uint8Array) || input.length > IMPORT_MAPPING_LIMITS.rootBytes)
        invalid();
      const bytes = input.slice(),
        root = decodeImportMappingRoot(bytes);
      if (!bytesEqual(encodeImportMappingRoot(root), bytes)) invalid();
      return run<boolean>("readwrite", ["drafts", "retired"], (tx, done, guard) => {
        const retired = tx.objectStore("retired").get([scope, id]);
        retired.onsuccess = guard(() => {
          if (marker(retired.result, scope, id)) {
            done(false);
            return;
          }
          const read = tx.objectStore("drafts").get([scope, id]);
          read.onsuccess = guard(() => {
            const row = draft(read.result);
            if (!row || row.rootBytes !== null || row.revision !== revision) {
              done(false);
              return;
            }
            if (
              !sourceEqual(row.source, root.source) ||
              row.bytes !== root.catalog.bytes + root.rules.bytes ||
              row.revision !== root.catalog.pages + root.rules.pages
            )
              invalid();
            tx.objectStore("drafts").put({ ...row, rootBytes: bytes });
            done(true);
          });
        });
      });
    },
    async readReference(scope) {
      active();
      scoped(scope);
      return run("readonly", ["references"], (tx, done, guard) => {
        const read = tx.objectStore("references").get(scope);
        read.onsuccess = guard(() => done(reference(read.result, scope)));
      });
    },
    async compareExchangeReference(scope, expected, next) {
      active();
      scoped(scope);
      if (expected !== null) decodeImportMappingRecovery(expected, scope);
      const selected = decodeImportMappingRecovery(next, scope);
      return run<boolean>("readwrite", ["drafts", "references", "retired"], (tx, done, guard) => {
        const read = tx.objectStore("references").get(scope);
        read.onsuccess = guard(() => {
          if (reference(read.result, scope) !== expected) {
            done(false);
            return;
          }
          const retired = tx.objectStore("retired").get([scope, selected.draftId]);
          retired.onsuccess = guard(() => {
            if (marker(retired.result, scope, selected.draftId)) {
              done(false);
              return;
            }
            const target = tx.objectStore("drafts").get([scope, selected.draftId]);
            target.onsuccess = guard(() => {
              const row = draft(target.result);
              if (!row?.rootBytes) throw new ImportMappingDraftError("missing");
              if (
                hashImportMappingRoot(decodeImportMappingRoot(row.rootBytes)) !==
                hashImportMappingRoot(selected.root)
              )
                invalid();
              tx.objectStore("references").put({ scope, value: next });
              done(true);
            });
          });
        });
      });
    },
    async retire(scope, id, rootSha256, expected) {
      active();
      scoped(scope, id);
      const selected = decodeImportMappingRecovery(expected, scope);
      if (selected.draftId !== id || hashImportMappingRoot(selected.root) !== rootSha256) invalid();
      return run<boolean>("readwrite", [...stores], (tx, done, guard) => {
        const ref = tx.objectStore("references").get(scope);
        ref.onsuccess = guard(() => {
          const value = reference(ref.result, scope),
            read = tx.objectStore("drafts").get([scope, id]);
          read.onsuccess = guard(() => {
            const row = draft(read.result);
            if (value === null && !row) {
              tx.objectStore("retired").put({ scope, id });
              done(true);
              return;
            }
            if (
              value !== expected ||
              !row?.rootBytes ||
              hashImportMappingRoot(decodeImportMappingRoot(row.rootBytes)) !== rootSha256
            ) {
              done(false);
              return;
            }
            tx.objectStore("references").delete(scope);
            tx.objectStore("retired").put({ scope, id });
            tx.objectStore("pages").delete(pageRange(scope, id));
            tx.objectStore("drafts").delete([scope, id]);
            done(true);
          });
        });
      });
    },
    async readPending(scope) {
      active();
      scoped(scope);
      return run("readonly", ["pending"], (tx, done, guard) => {
        const read = tx.objectStore("pending").get(scope);
        read.onsuccess = guard(() => done(pendingReference(read.result, scope)));
      });
    },
    async compareExchangePending(scope, expected, next) {
      active();
      scoped(scope);
      const frozenNext = next,
        frozenExpected = expected;
      const selected = decodeImportMappingPending(frozenNext, scope),
        target = decodeImportMappingRecovery(selected.nextReference, scope);
      if (frozenExpected !== null) decodeImportMappingPending(frozenExpected, scope);
      return run<boolean>("readwrite", [...stores], (tx, done, guard) => {
        const read = tx.objectStore("pending").get(scope);
        read.onsuccess = guard(() => {
          const old = pendingReference(read.result, scope);
          if (old !== frozenExpected || (old !== null && old !== frozenNext)) {
            done(false);
            return;
          }
          const fence = tx.objectStore("retired").get([scope, target.draftId]);
          fence.onsuccess = guard(() => {
            if (marker(fence.result, scope, target.draftId)) {
              done(false);
              return;
            }
            const ref = tx.objectStore("references").get(scope);
            ref.onsuccess = guard(() => {
              if (old === null && reference(ref.result, scope) !== selected.expectedReference) {
                done(false);
                return;
              }
              const header = tx.objectStore("drafts").get([scope, target.draftId]);
              header.onsuccess = guard(() => {
                const row = draft(header.result);
                if (
                  row &&
                  (!sourceEqual(row.source, target.root.source) ||
                    (row.rootBytes &&
                      hashImportMappingRoot(decodeImportMappingRoot(row.rootBytes)) !==
                        hashImportMappingRoot(target.root)))
                )
                  invalid();
                tx.objectStore("pending").put({ scope, value: frozenNext });
                done(true);
              });
            });
          });
        });
      });
    },
    async clearPending(scope, expected) {
      active();
      scoped(scope);
      const selected = decodeImportMappingPending(expected, scope),
        target = decodeImportMappingRecovery(selected.nextReference, scope);
      return run<boolean>("readwrite", [...stores], (tx, done, guard) => {
        const read = tx.objectStore("pending").get(scope);
        read.onsuccess = guard(() => {
          if (pendingReference(read.result, scope) !== expected) {
            done(false);
            return;
          }
          const ref = tx.objectStore("references").get(scope);
          ref.onsuccess = guard(() => {
            if (reference(ref.result, scope) !== selected.nextReference) {
              done(false);
              return;
            }
            const header = tx.objectStore("drafts").get([scope, target.draftId]);
            header.onsuccess = guard(() => {
              const row = draft(header.result);
              if (
                !row?.rootBytes ||
                !sourceEqual(row.source, target.root.source) ||
                hashImportMappingRoot(decodeImportMappingRoot(row.rootBytes)) !==
                  hashImportMappingRoot(target.root)
              )
                invalid();
              tx.objectStore("pending").delete(scope);
              done(true);
            });
          });
        });
      });
    },
    async abandonPending(scope, expected) {
      active();
      scoped(scope);
      const selected = decodeImportMappingPending(expected, scope),
        target = decodeImportMappingRecovery(selected.nextReference, scope);
      return run<boolean>("readwrite", [...stores], (tx, done, guard) => {
        const read = tx.objectStore("pending").get(scope);
        read.onsuccess = guard(() => {
          if (pendingReference(read.result, scope) !== expected) {
            done(false);
            return;
          }
          const ref = tx.objectStore("references").get(scope);
          ref.onsuccess = guard(() => {
            if (reference(ref.result, scope) === selected.nextReference) {
              done(false);
              return;
            }
            const header = tx.objectStore("drafts").get([scope, target.draftId]);
            header.onsuccess = guard(() => {
              const row = draft(header.result);
              if (
                row &&
                (!sourceEqual(row.source, target.root.source) ||
                  (row.rootBytes &&
                    hashImportMappingRoot(decodeImportMappingRoot(row.rootBytes)) !==
                      hashImportMappingRoot(target.root)))
              )
                invalid();
              tx.objectStore("retired").put({ scope, id: target.draftId });
              tx.objectStore("pages").delete(pageRange(scope, target.draftId));
              tx.objectStore("drafts").delete([scope, target.draftId]);
              tx.objectStore("pending").delete(scope);
              done(true);
            });
          });
        });
      });
    },
    publications,
    close,
  };
  return api;
}
