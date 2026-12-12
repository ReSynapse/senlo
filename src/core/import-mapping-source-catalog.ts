/** Complete source-v2 review catalog. The borrowed plan remains its original
 * authority; this owned disk index neither mutates the source nor publishes mail.
 * Paths are stored once. Ancestors retain a locator/length, never copied prefixes. */
import { z } from "zod";
import type { ArchiveStoreFactory } from "./archive-store.ts";
import { ARCHIVE_CHUNK_BYTES, archiveSha256 } from "./archive-hash.ts";
import { ArchiveBlockSha256 } from "./archive-block-sha256.ts";
import { archivePathKey, archiveSourcePath } from "./archive-selection.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata } from "./archive-metadata.ts";
import { sourceImportRoot } from "./contracts/mail-source-import.ts";
import {
  IMPORT_MAPPING_LIMITS,
  importMappingSelector,
  type ImportMappingCatalogRecord,
} from "./contracts/import-mapping.ts";
import { bindImportMappingSourceRoot } from "./import-mapping-source.ts";
import {
  importMappingSelectorHash,
  checkImportMappingCatalogRecord,
} from "./import-mapping-manifest.ts";
import {
  sourcePlanFile,
  sourcePlanRecord,
  SOURCE_PLAN_LIMITS,
  type SourcePlanRecord,
} from "./mail-source-record.ts";
import type { SourceArchivePlan } from "./mail-source-plan.ts";
import { ArchiveV2InventoryHash } from "./portable-v2-state.ts";
import {
  beginProtonLabelStream,
  stepProtonLabelStream,
  type ProtonLabelCheckpoint,
} from "./proton-label-stream.ts";
import {
  beginProtonMetadataStream,
  stepProtonMetadataStream,
  ProtonMetadataStreamError,
  PROTON_METADATA_STREAM_LIMITS,
  type ProtonMetadataCheckpoint,
} from "./proton-metadata-stream.ts";
import type { ProtonSourceLabel } from "./source-json.ts";
import type {
  ImportMappingReviewPorts,
  ImportMappingCatalogQuery,
} from "./models/import-mapping-review.ts";

export const SOURCE_MAPPING_CATALOG_LIMITS = Object.freeze({
  stepCandidates: 32,
  pageRecords: 64,
  pageBytes: 1024 * 1024,
});
export class SourceImportMappingCatalogError extends Error {
  constructor(
    readonly code: "invalid" | "changed" | "incomplete" | "unsupported" | "closed" | "busy",
  ) {
    super(
      code === "incomplete"
        ? "Complete source catalog review is still in progress."
        : code === "unsupported"
          ? "The source catalog exceeds a supported metadata or storage bound. No partial catalog is available."
          : code === "changed"
            ? "Original source evidence changed. Select and review the complete archive again."
            : code === "closed"
              ? "Source mapping catalog review is closed."
              : code === "busy"
                ? "Finish the current source catalog action first."
                : "Source catalog evidence is inconsistent or incomplete.",
    );
    this.name = "SourceImportMappingCatalogError";
  }
}
const natural = z.number().int().nonnegative().safe(),
  digest = z.string().regex(/^[a-f0-9]{64}$/),
  witness = z
    .object({
      labelId: z.string().min(1).max(65536),
      name: z.string().max(65536).nullable(),
      parentId: z.string().max(65536).nullable(),
      path: z.string().max(65536).nullable(),
    })
    .strict(),
  locator = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("none") }).strict(),
    z.object({ kind: z.literal("root") }).strict(),
    z.object({ kind: z.literal("path"), file: digest, length: natural.max(65536) }).strict(),
    z.object({ kind: z.literal("label"), id: digest }).strict(),
  ]),
  indexed = z.object({ selector: importMappingSelector, locator }).strict();
type File = z.output<typeof sourcePlanFile>;
type Indexed = z.output<typeof indexed>;
const numberKey = (n: number) => String(n).padStart(16, "0");
const bytesEqual = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);
function fail(code: ConstructorParameters<typeof SourceImportMappingCatalogError>[0]): never {
  throw new SourceImportMappingCatalogError(code);
}

/** step() is explicitly resumable in this live session, with at most32 candidate
 * or bounded parser/scan work units. Closing never closes the borrowed source.
 * A failed/ambiguous storage step permanently fences this index; restart from the
 * original plan rather than advancing an uncertain cursor. No partial exposure. */
export async function createSourceImportMappingCatalog(
  plan: SourceArchivePlan,
  options: {
    scope: string;
    createStore: ArchiveStoreFactory;
    signal?: AbortSignal;
    isCurrent?(): boolean;
  },
) {
  const scope = z.string().min(1).max(512).parse(options.scope),
    root = sourceImportRoot.parse(plan.summary),
    rootBytes = encodeArchiveMetadata(root, 16384),
    binding = Object.freeze(bindImportMappingSourceRoot("source-v2", rootBytes)),
    snapshot = archiveSha256(
      encodeArchiveMetadata({ format: "senlo-source-mapping-catalog-v1", source: binding }, 1024),
    );
  let closed = false,
    failed = false,
    busy = false,
    ready = false,
    closing: Promise<void> | null = null,
    running: Promise<unknown> | null = null;
  function current(signal?: AbortSignal) {
    if (closed || options.signal?.aborted || signal?.aborted || options.isCurrent?.() === false)
      fail("closed");
    if (failed) fail("invalid");
    if (!bytesEqual(encodeArchiveMetadata(sourceImportRoot.parse(plan.summary), 16384), rootBytes))
      fail("changed");
  }
  current();
  const store = await options.createStore(options.signal);
  let writtenBytes = 0,
    candidates = 0,
    phase: "root" | "files" | "labels" | "items" | "order" | "done" = "root",
    fileCount = 0,
    fileBytes = 0,
    fileCursor: string | undefined,
    previousFile = "",
    labelsFile: File | null = null,
    filePending: {
      file: File;
      key: string;
      next: string | null;
      exact: boolean;
      scan: number;
      hash: ArchiveBlockSha256;
      tail: number[];
    } | null = null,
    labelCheckpoint: ProtonLabelCheckpoint | null = null,
    itemOrdinal = 0,
    readyItems = 0,
    itemPending: {
      record: SourcePlanRecord;
      checkpoint: ProtonMetadataCheckpoint | null;
      staged: number;
      at: number;
      mode: "parse" | "promote" | "discard";
    } | null = null,
    orderCursor: string | undefined,
    ordered = 0;
  const filesHash = new ArchiveV2InventoryHash(),
    itemsHash = new ArchiveV2InventoryHash();
  async function dispose() {
    if (closing) return closing;
    closed = true;
    options.signal?.removeEventListener("abort", aborted);
    filePending?.hash.destroy();
    filesHash.destroy();
    itemsHash.destroy();
    closing = (async () => {
      await running?.catch(() => {});
      await store.dispose();
    })();
    return closing;
  }
  function aborted() {
    void dispose().catch(() => {});
  }
  options.signal?.addEventListener("abort", aborted, { once: true });
  async function insert(key: string, bytes: Uint8Array) {
    current();
    if (writtenBytes + bytes.length > IMPORT_MAPPING_LIMITS.logicalBytes) fail("unsupported");
    if (!(await store.insert(key, bytes))) fail("invalid");
    current();
    writtenBytes += bytes.length;
  }
  async function fileAt(key: string) {
    const bytes = await store.get("path/" + key);
    current();
    if (!bytes) fail("invalid");
    const file = sourcePlanFile.parse(decodeArchiveMetadata(bytes, 256 * 1024));
    if (archiveSourcePath(file.path) !== file.path || archivePathKey(file.path) !== key)
      fail("invalid");
    return file;
  }
  async function materialize(value: Indexed): Promise<ImportMappingCatalogRecord["witness"]> {
    const place = value.locator;
    if (place.kind === "none") return null;
    if (place.kind === "root") return { path: "" };
    if (place.kind === "label") {
      const bytes = await store.get("label/" + place.id);
      current();
      if (!bytes) fail("invalid");
      return witness.parse(decodeArchiveMetadata(bytes, IMPORT_MAPPING_LIMITS.pageBytes));
    }
    const file = await fileAt(place.file);
    if (place.length > file.path.length) fail("invalid");
    return { path: file.path.slice(0, place.length) };
  }
  async function add(value: Indexed) {
    const checked = indexed.parse(value),
      key = importMappingSelectorHash(binding, checked.selector),
      encoded = encodeArchiveMetadata(checked, 4096),
      old = await store.get("selector/" + key);
    current();
    if (old) {
      const previous = indexed.parse(decodeArchiveMetadata(old, 4096));
      if (
        !bytesEqual(
          encodeArchiveMetadata(previous.selector, 1024),
          encodeArchiveMetadata(checked.selector, 1024),
        ) ||
        !bytesEqual(
          encodeArchiveMetadata(await materialize(previous), IMPORT_MAPPING_LIMITS.pageBytes),
          encodeArchiveMetadata(await materialize(checked), IMPORT_MAPPING_LIMITS.pageBytes),
        )
      )
        fail("invalid");
      current();
      return;
    }
    await insert("selector/" + key, encoded);
    candidates++;
  }
  async function label(id: string, definition?: ProtonSourceLabel) {
    if (!id || id.length > 65536) fail("unsupported");
    const key = archivePathKey(id),
      row = witness.parse({
        labelId: id,
        name: definition?.Name ?? null,
        parentId: definition?.ParentID ?? null,
        path: definition?.Path ?? null,
      }),
      old = await store.get("label/" + key);
    current();
    if (old) {
      const previous = witness.parse(decodeArchiveMetadata(old, IMPORT_MAPPING_LIMITS.pageBytes));
      if (previous.labelId !== id || definition) fail("invalid");
    } else
      await insert("label/" + key, encodeArchiveMetadata(row, IMPORT_MAPPING_LIMITS.pageBytes));
    if (!root.labels) fail("invalid");
    await add({
      selector: { kind: "proton-label-id", labelsSha256: root.labels.sha256, labelIdSha256: key },
      locator: { kind: "label", id: key },
    });
  }
  async function range(file: File, start: number, end: number) {
    current();
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > file.size ||
      end - start > 65536
    )
      fail("invalid");
    const bytes = new Uint8Array(end - start);
    for (let at = start; at < end;) {
      const index = Math.floor(at / ARCHIVE_CHUNK_BYTES),
        part = await plan.sourceFileChunk(file.path, index);
      current();
      const expected = Math.min(ARCHIVE_CHUNK_BYTES, file.size - index * ARCHIVE_CHUNK_BYTES);
      if (!(part instanceof Uint8Array) || part.length !== expected) fail("changed");
      const offset = at - index * ARCHIVE_CHUNK_BYTES,
        size = Math.min(end - at, part.length - offset);
      if (size <= 0) fail("invalid");
      bytes.set(part.subarray(offset, offset + size), at - start);
      at += size;
    }
    return bytes;
  }
  const spool = {
    insert: (key: string, bytes: Uint8Array) => {
      return (async () => {
        const old = await store.get(key);
        current();
        if (old) {
          if (!bytesEqual(old, bytes)) fail("invalid");
          return false;
        }
        await insert(key, bytes);
        return true;
      })();
    },
    get: async (key: string) => {
      const value = await store.get(key);
      current();
      return value;
    },
  };
  async function fileStep() {
    if (!filePending) {
      const page = await plan.sourceFiles(fileCursor, 1);
      current();
      if (page.files.length !== 1) fail("invalid");
      const file = sourcePlanFile.parse(page.files[0]);
      if (archiveSourcePath(file.path) !== file.path) fail("invalid");
      const key = archivePathKey(file.path);
      if (
        key <= previousFile ||
        fileCount >= root.sourceFileCount ||
        (page.nextCursor !== null && page.nextCursor !== "file/" + key)
      )
        fail("invalid");
      await insert("path/" + key, encodeArchiveMetadata(file, 256 * 1024));
      filesHash.add(key, archiveSha256(encodeArchiveMetadata(file, 256 * 1024)));
      fileCount++;
      fileBytes += file.size;
      if (fileBytes > root.sourceBytes) fail("invalid");
      if (root.labels?.pathSha256 === key) {
        if (labelsFile || root.labels.size !== file.size || root.labels.sha256 !== file.sha256)
          fail("invalid");
        labelsFile = file;
      }
      previousFile = key;
      filePending = {
        file,
        key,
        next: page.nextCursor,
        exact: false,
        scan: 0,
        hash: new ArchiveBlockSha256(),
        tail: [],
      };
    }
    const value = filePending;
    if (!value.exact) {
      await add({
        selector: { kind: "source-container", mode: "exact-file", pathSha256: value.key },
        locator: { kind: "path", file: value.key, length: value.file.path.length },
      });
      value.exact = true;
      return;
    }
    const path = value.file.path;
    while (value.scan < path.length) {
      const code = path.charCodeAt(value.scan);
      if (code === 47) {
        const copy = new ArchiveBlockSha256(value.hash.checkpoint());
        let sha: string;
        try {
          copy.update(Uint8Array.from(value.tail));
          sha = copy.digest();
        } finally {
          copy.destroy();
        }
        await add({
          selector: { kind: "source-container", mode: "directory-subtree", pathSha256: sha },
          locator: { kind: "path", file: value.key, length: value.scan },
        });
        value.tail.push(47, 0);
        if (value.tail.length === 64) {
          value.hash.update(Uint8Array.from(value.tail));
          value.tail = [];
        }
        value.scan++;
        return;
      }
      value.tail.push(code & 255, code >>> 8);
      if (value.tail.length === 64) {
        value.hash.update(Uint8Array.from(value.tail));
        value.tail = [];
      }
      value.scan++;
    }
    value.hash.destroy();
    fileCursor = value.next ?? undefined;
    filePending = null;
    if (value.next === null) {
      if (
        fileCount !== root.sourceFileCount ||
        fileBytes !== root.sourceBytes ||
        filesHash.digest() !== root.sourceFilesSha256 ||
        !!root.labels !== !!labelsFile
      )
        fail("invalid");
      phase = root.labels ? "labels" : "items";
    }
  }
  async function labelsStep() {
    if (!labelsFile || !root.labels) fail("invalid");
    const source = { id: root.labels.pathSha256, size: labelsFile.size, sha256: labelsFile.sha256 };
    labelCheckpoint ??= beginProtonLabelStream(source);
    const result = await stepProtonLabelStream(
      source,
      labelCheckpoint,
      { readRange: (start, end) => range(labelsFile!, start, end), spool },
      { maxLabels: 1, signal: options.signal },
    );
    current();
    for (const item of result.labels) await label(item.label.ID, item.label);
    labelCheckpoint = result.checkpoint;
    if (result.done) phase = "items";
  }
  const provisional = (item: number, index: number) =>
    "pending-label/" + numberKey(item) + "/" + numberKey(index);
  async function itemStep() {
    if (!itemPending) {
      if (itemOrdinal === root.totalCount) {
        if (readyItems !== root.readyCount || itemsHash.digest() !== root.inventorySha256)
          fail("invalid");
        phase = "order";
        return;
      }
      const record = sourcePlanRecord.parse(await plan.entry(itemOrdinal));
      current();
      if (record.ordinal !== itemOrdinal) fail("invalid");
      const encoded = encodeArchiveMetadata(record, SOURCE_PLAN_LIMITS.recordBytes);
      itemsHash.add(record.sourceKey, archiveSha256(encoded));
      if (!record.issue) readyItems++;
      await add({
        selector: {
          kind: "source-folder-group",
          originFolder: record.originFolder,
          folder: record.folder,
        },
        locator: { kind: "none" },
      });
      if (root.source !== "proton" || !record.metadata) {
        if (root.source === "proton" && !record.issue) fail("invalid");
        itemOrdinal++;
        return;
      }
      const metadata = await fileAt(archivePathKey(record.metadata.path));
      if (metadata.size !== record.metadata.size || metadata.sha256 !== record.metadata.sha256)
        fail("invalid");
      if (metadata.size > PROTON_METADATA_STREAM_LIMITS.fileBytes) {
        if (!record.issue) fail("invalid");
        itemOrdinal++;
        return;
      }
      itemPending = {
        record,
        checkpoint: beginProtonMetadataStream({
          id: archivePathKey(metadata.path),
          size: metadata.size,
          sha256: metadata.sha256,
        }),
        staged: 0,
        at: 0,
        mode: "parse",
      };
      return;
    }
    const value = itemPending;
    if (value.mode === "parse") {
      const metadata = value.record.metadata!;
      const file = await fileAt(archivePathKey(metadata.path));
      let result: Awaited<ReturnType<typeof stepProtonMetadataStream>>;
      try {
        result = await stepProtonMetadataStream(
          { id: archivePathKey(file.path), size: file.size, sha256: file.sha256 },
          value.checkpoint!,
          { readRange: (start, end) => range(file, start, end), spool },
          { maxLabels: 1, signal: options.signal },
        );
      } catch (error) {
        current();
        if (
          value.record.issue &&
          error instanceof ProtonMetadataStreamError &&
          error.code === "invalid"
        ) {
          value.mode = "discard";
          return;
        }
        throw error;
      }
      current();
      for (const entry of result.labelIds) {
        if (entry.ordinal !== value.staged) fail("invalid");
        await insert(
          provisional(itemOrdinal, value.staged++),
          encodeArchiveMetadata({ id: entry.id }, 256 * 1024),
        );
      }
      value.checkpoint = result.checkpoint;
      if (result.done) {
        const summary = result.summary;
        if (!summary) fail("invalid");
        if (summary.payload?.labelsOverflow) fail("unsupported");
        const valid =
          summary.version === 1 && summary.presence.LabelIDs && summary.payload?.ID !== undefined;
        if (!value.record.issue && (!valid || summary.payload?.WriterType !== 0)) fail("invalid");
        if (
          valid &&
          (summary.payload!.labelCount !== value.staged ||
            (!value.record.issue && value.record.labelCount !== value.staged))
        )
          fail("invalid");
        value.mode = valid ? "promote" : "discard";
      }
      return;
    }
    if (value.at < value.staged) {
      const key = provisional(itemOrdinal, value.at++),
        encoded = await store.get(key);
      current();
      if (!encoded) fail("invalid");
      const row = z
        .object({ id: z.string().max(65536) })
        .strict()
        .parse(decodeArchiveMetadata(encoded, 256 * 1024));
      if (value.mode === "promote") await label(row.id);
      await store.delete(key);
      current();
      return;
    }
    itemPending = null;
    itemOrdinal++;
  }
  async function orderStep() {
    const page = await store.page({ prefix: "selector/", after: orderCursor, limit: 1 });
    current();
    if (page.records.length > 1) fail("invalid");
    const row = page.records[0];
    if (row) {
      const key = row.key.slice("selector/".length);
      digest.parse(key);
      const value = indexed.parse(decodeArchiveMetadata(row.bytes, 4096));
      if (importMappingSelectorHash(binding, value.selector) !== key) fail("invalid");
      await insert("ordinal/" + key, encodeArchiveMetadata({ ordinal: ordered++ }, 256));
      orderCursor = row.key;
    }
    if (page.nextCursor === null) {
      const count = await store.count("selector/");
      current();
      if (count !== ordered || count !== candidates) fail("invalid");
      phase = "done";
      ready = true;
    }
  }
  async function operation<T>(work: () => Promise<T>) {
    current();
    if (busy) fail("busy");
    busy = true;
    const task = work();
    running = task;
    try {
      const result = await task;
      current();
      return result;
    } catch (error) {
      if (
        !(
          error instanceof SourceImportMappingCatalogError &&
          ["incomplete", "busy"].includes(error.code)
        )
      )
        failed = true;
      throw error;
    } finally {
      busy = false;
      if (running === task) running = null;
    }
  }
  function query(query: { scope: string; source: unknown; snapshot: string; signal: AbortSignal }) {
    current(query.signal);
    if (!ready) fail("incomplete");
    if (
      query.scope !== scope ||
      query.snapshot !== snapshot ||
      !bytesEqual(encodeArchiveMetadata(query.source, 1024), encodeArchiveMetadata(binding, 1024))
    )
      fail("changed");
  }
  async function record(key: string, bytes: Uint8Array) {
    const value = indexed.parse(decodeArchiveMetadata(bytes, 4096)),
      encoded = await store.get("ordinal/" + key);
    current();
    if (!encoded) fail("invalid");
    const ordinal = z
      .object({ ordinal: natural })
      .strict()
      .parse(decodeArchiveMetadata(encoded, 256)).ordinal;
    return checkImportMappingCatalogRecord(binding, {
      ordinal,
      selectorSha256: key,
      selector: value.selector,
      witness: await materialize(value),
    });
  }
  const catalog: ImportMappingReviewPorts["catalog"] = {
    page(input: ImportMappingCatalogQuery) {
      return operation(async () => {
        query(input);
        if (input.limit !== 64 || (input.after !== null && !digest.safeParse(input.after).success))
          fail("invalid");
        // One index row at a time: page framing and materialized witness bytes are
        // accounted before admitting the next row into this bounded response.
        const records: ImportMappingCatalogRecord[] = [];
        let after = input.after ? "selector/" + input.after : undefined,
          nextCursor: string | null = null;
        for (let n = 0; n < 64; n++) {
          const page = await store.page({ prefix: "selector/", after, limit: 1 });
          current(input.signal);
          const row = page.records[0];
          if (!row) break;
          const key = row.key.slice(9),
            value = await record(key, row.bytes);
          current(input.signal);
          try {
            encodeArchiveMetadata(
              {
                scope,
                source: binding,
                snapshot,
                records: [...records, value],
                nextCursor: page.nextCursor === null ? null : key,
              },
              IMPORT_MAPPING_LIMITS.pageBytes,
            );
          } catch {
            if (!records.length) fail("unsupported");
            nextCursor = records.at(-1)!.selectorSha256;
            break;
          }
          records.push(value);
          after = row.key;
          nextCursor = page.nextCursor === null ? null : key;
          if (page.nextCursor === null) break;
        }
        query(input);
        return { scope, source: { ...binding }, snapshot, records, nextCursor };
      });
    },
    get(input) {
      return operation(async () => {
        query(input);
        digest.parse(input.selectorSha256);
        const bytes = await store.get("selector/" + input.selectorSha256);
        current(input.signal);
        const result = bytes ? await record(input.selectorSha256, bytes) : null;
        query(input);
        return { scope, source: { ...binding }, snapshot, record: result };
      });
    },
  };
  try {
    current();
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    binding,
    snapshot,
    catalog,
    get complete() {
      current();
      return ready;
    },
    get count() {
      current();
      return ready ? candidates : null;
    },
    step(maxCandidates: number = SOURCE_MAPPING_CATALOG_LIMITS.stepCandidates) {
      return operation(async () => {
        if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 32)
          fail("invalid");
        let work = 0;
        while (!ready && work < maxCandidates) {
          if (phase === "root") {
            await add({
              selector: {
                kind: "source-container",
                mode: "directory-subtree",
                pathSha256: archivePathKey(""),
              },
              locator: { kind: "root" },
            });
            phase = "files";
          } else if (phase === "files") await fileStep();
          else if (phase === "labels") await labelsStep();
          else if (phase === "items") await itemStep();
          else if (phase === "order") await orderStep();
          current();
          work++;
        }
        return { complete: ready, processed: work, candidates, phase };
      });
    },
    dispose,
  };
}
export type SourceImportMappingCatalog = Awaited<
  ReturnType<typeof createSourceImportMappingCatalog>
>;
