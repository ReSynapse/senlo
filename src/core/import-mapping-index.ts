/** A bounded verifier scratch index, never durable reviewed choices. The caller
 * transfers one fresh private ArchiveStore lease. The manifest verifier checks
 * source-bound identity and witness membership before insertion and after reads;
 * this adapter only enforces the record codec, key and storage boundaries. */
import { ArchiveStoreError, type ArchiveStore } from "./archive-store.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata } from "./archive-metadata.ts";
import {
  IMPORT_MAPPING_LIMITS,
  importMappingCatalogRecord,
  type ImportMappingCatalogRecord,
} from "./contracts/import-mapping.ts";
import type { ImportMappingCatalogIndex } from "./import-mapping-manifest.ts";

export interface DisposableImportMappingCatalogIndex extends ImportMappingCatalogIndex {
  /** Immediately fences new/in-flight results and removes this scratch lease
   * only. A failed removal may be retried; reviewed draft storage is not owned. */
  dispose(): Promise<void>;
}
const prefix = "mapping-catalog/";
function key(hash: string) {
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash))
    throw new ArchiveStoreError("invalid");
  return prefix + hash;
}
function failure(error: unknown): Error {
  return error instanceof ArchiveStoreError ? error : new ArchiveStoreError("io");
}
export function createImportMappingCatalogIndex(
  store: ArchiveStore,
): DisposableImportMappingCatalogIndex {
  let closed = false,
    disposing: Promise<void> | undefined;
  function active() {
    if (closed) throw new ArchiveStoreError("closed");
  }
  return {
    async insert(input: ImportMappingCatalogRecord) {
      active();
      let record: ImportMappingCatalogRecord, bytes: Uint8Array;
      try {
        record = importMappingCatalogRecord.parse(input);
        bytes = encodeArchiveMetadata(record, IMPORT_MAPPING_LIMITS.pageBytes);
      } catch {
        throw new ArchiveStoreError("invalid");
      }
      try {
        const inserted = await store.insert(key(record.selectorSha256), bytes);
        active();
        return inserted;
      } catch (error) {
        active();
        throw failure(error);
      }
    },
    async get(selectorSha256: string) {
      active();
      const recordKey = key(selectorSha256);
      let bytes: Uint8Array | null;
      try {
        bytes = await store.get(recordKey);
        active();
      } catch (error) {
        active();
        throw failure(error);
      }
      if (bytes === null) return null;
      try {
        const record = importMappingCatalogRecord.parse(
          decodeArchiveMetadata(bytes, IMPORT_MAPPING_LIMITS.pageBytes),
        );
        if (record.selectorSha256 !== selectorSha256) throw new ArchiveStoreError("io");
        const canonical = encodeArchiveMetadata(record, IMPORT_MAPPING_LIMITS.pageBytes);
        if (
          canonical.length !== bytes.length ||
          !canonical.every((value, index) => value === bytes[index])
        )
          throw new ArchiveStoreError("io");
        return record;
      } catch {
        throw new ArchiveStoreError("io");
      }
    },
    dispose() {
      closed = true;
      if (disposing) return disposing;
      try {
        disposing = store.dispose().catch((error) => {
          disposing = undefined;
          throw failure(error);
        });
        return disposing;
      } catch (error) {
        return Promise.reject(failure(error));
      }
    },
  };
}
