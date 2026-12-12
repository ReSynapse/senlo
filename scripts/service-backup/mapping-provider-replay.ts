/** Isolated Node provider transition replay. Source-faithful mechanics; independent
 * source-file integrity and completed JSON grammar are audited separately. */
/** Original-source provider census. Every returned fact remains provisional until
 * done and the caller atomically commits entries with this trusted private cursor.
 * Ports must prove current ownership and immutable source bytes on every access. */
import { z } from "zod";
import {
  archiveSha256,
  archivePathKey,
  sourceImportRoot,
  sourcePlanRecord,
  SOURCE_PLAN_LIMITS,
  type SourceImportRoot,
  type SourcePlanRecord,
  bindImportMappingSourceRoot,
  ARCHIVE_V2_INVENTORY_START,
  archiveV2InventoryNext,
  fileFolder,
  protonFolder,
} from "./mapping-replay-codecs.ts";
import { sourceFixtureMetadata as encodeArchiveMetadata } from "./source-fixture.ts";
import { decodeOfflineMappingTree as decodeArchiveMetadata } from "./import-mapping.ts";
import {
  offlineMappingVerificationBinding as mappingVerificationBinding,
  offlineMappingVerificationIndexEntry as mappingVerificationIndexEntry,
  type OfflineMappingVerificationBinding as MappingVerificationBinding,
  type OfflineMappingVerificationIndexEntry as MappingVerificationIndexEntry,
} from "./import-mapping-index.ts";
import {
  beginProtonLabelStream,
  stepProtonLabelStream,
  encodeProtonLabelCheckpoint,
  decodeProtonLabelCheckpoint,
  type ProtonLabelStreamPorts,
  type ProtonLabelCheckpoint,
} from "./proton-label-replay.ts";
import {
  beginProtonMetadataStream,
  stepProtonMetadataStream,
  encodeProtonMetadataCheckpoint,
  decodeProtonMetadataCheckpoint,
  ProtonMetadataStreamError,
  type ProtonMetadataCheckpoint,
} from "./proton-metadata-replay.ts";

export const IMPORT_MAPPING_PROVIDER_LIMITS = Object.freeze({
  cursorBytes: 1024 * 1024,
  entryBytes: 1024 * 1024,
  entries: 8,
  defaultBytes: 32 * 1024,
  stepBytes: 128 * 1024,
});
const count = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .max(8 * 1024 ** 4)
    .refine((n) => !Object.is(n, -0)),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  id = z.uuid();
export const importMappingProviderFile = z
  .object({ id, pathSha256: hash, size: count, sha256: hash })
  .strict();
export type ImportMappingProviderFile = z.output<typeof importMappingProviderFile>;
const original = sourcePlanRecord
  .pick({
    issue: true,
    folder: true,
    originFolder: true,
    unread: true,
    starred: true,
    labelCount: true,
    labelsIncomplete: true,
  })
  .strict();
const activeItem = z
  .object({
    id,
    sha256: hash,
    file: importMappingProviderFile,
    original,
    mode: z.enum(["parse", "promote"]),
    pages: count,
    ids: count.max(1000),
    promotePage: count,
    promotedIds: count.max(1000),
    idsSha256: hash,
    promotedSha256: hash,
    systemMask: count.max(2047),
    parser: z.unknown().nullable(),
  })
  .strict();
const cursorSchema = z
  .object({
    format: z.literal("senlo-import-mapping-provider-v1"),
    root: sourceImportRoot,
    binding: mappingVerificationBinding,
    phase: z.enum(["labels", "items", "done"]),
    ordinal: count,
    ready: count,
    rejected: count,
    inventorySha256: hash,
    labels: z.object({ file: importMappingProviderFile, parser: z.unknown() }).strict().nullable(),
    item: activeItem.nullable(),
  })
  .strict();
export type ImportMappingProviderCursor = z.output<typeof cursorSchema>;
type MetadataPage = Extract<MappingVerificationIndexEntry, { kind: "metadata-id-page" }>;
export interface ImportMappingProviderPorts {
  readItem(ordinal: number): Promise<{
    id: string;
    sha256: string;
    record: SourcePlanRecord;
    metadataFile: ImportMappingProviderFile | null;
  }>;
  labelsFile(): Promise<ImportMappingProviderFile | null>;
  readRange(file: ImportMappingProviderFile, start: number, end: number): Promise<Uint8Array>;
  spool: ProtonLabelStreamPorts["spool"];
  readMetadataIdPage(query: {
    sourceItemId: string;
    pageIndex: number;
  }): Promise<MetadataPage | null>;
}
export class ImportMappingProviderError extends Error {
  constructor(readonly code: "invalid" | "changed" | "unsupported") {
    super(
      code === "changed"
        ? "Original provider evidence changed."
        : code === "unsupported"
          ? "Complete provider census exceeds a supported source metadata bound."
          : "Original provider evidence is incomplete or inconsistent.",
    );
    this.name = "ImportMappingProviderError";
  }
}
function fail(code: ImportMappingProviderError["code"] = "invalid"): never {
  throw new ImportMappingProviderError(code);
}
function current(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Provider census stopped."), { name: "AbortError" });
}
function equal(a: unknown, b: unknown) {
  const left = encodeArchiveMetadata(a, 16384),
    right = encodeArchiveMetadata(b, 16384);
  return left.length === right.length && left.every((byte, i) => byte === right[i]);
}
function ownedRoot(input: SourceImportRoot, value: MappingVerificationBinding) {
  const root = sourceImportRoot.parse(input),
    binding = mappingVerificationBinding.parse(value),
    source = bindImportMappingSourceRoot("source-v2", encodeArchiveMetadata(root, 16384));
  if (source.rootSha256 !== binding.sourceRootSha256) fail("changed");
  return { root, binding };
}
function checked(input: ImportMappingProviderCursor) {
  const value = cursorSchema.parse(input);
  ownedRoot(value.root, value.binding);
  if (
    value.ordinal > value.root.totalCount ||
    value.ready + value.rejected !== value.ordinal ||
    value.ready > value.root.readyCount ||
    value.rejected > value.root.rejectedCount
  )
    fail();
  if (
    value.phase === "labels" &&
    (value.root.source !== "proton" || value.ordinal !== 0 || value.item)
  )
    fail();
  if (value.phase !== "labels" && value.labels) fail();
  if (value.item) {
    if (
      value.phase !== "items" ||
      value.ordinal >= value.root.totalCount ||
      value.item.pages > value.item.ids ||
      value.item.promotePage > value.item.pages ||
      value.item.promotedIds > value.item.ids
    )
      fail();
    if (value.item.mode === "parse") {
      const parser = decodeProtonMetadataCheckpoint(
        encodeProtonMetadataCheckpoint(value.item.parser as ProtonMetadataCheckpoint),
      );
      if (
        !equal(parser.source, {
          id: value.item.file.id,
          size: value.item.file.size,
          sha256: value.item.file.sha256,
        })
      )
        fail("changed");
      value.item.parser = parser;
    } else if (value.item.parser !== null) fail();
  }
  if (value.labels) {
    const parser = decodeProtonLabelCheckpoint(
      encodeProtonLabelCheckpoint(value.labels.parser as ProtonLabelCheckpoint),
    );
    if (
      !equal(parser.source, {
        id: value.labels.file.id,
        size: value.labels.file.size,
        sha256: value.labels.file.sha256,
      })
    )
      fail("changed");
    value.labels.parser = parser;
  }
  if (
    value.phase === "done" &&
    (value.item ||
      value.ordinal !== value.root.totalCount ||
      value.ready !== value.root.readyCount ||
      value.rejected !== value.root.rejectedCount ||
      value.inventorySha256 !== value.root.inventorySha256)
  )
    fail();
  return value;
}
export function encodeImportMappingProviderCursor(value: ImportMappingProviderCursor) {
  return encodeArchiveMetadata(checked(value), IMPORT_MAPPING_PROVIDER_LIMITS.cursorBytes);
}
export function decodeImportMappingProviderCursor(
  bytes: Uint8Array,
  root: SourceImportRoot,
  binding: MappingVerificationBinding,
) {
  const expected = ownedRoot(root, binding),
    value = checked(
      cursorSchema.parse(decodeArchiveMetadata(bytes, IMPORT_MAPPING_PROVIDER_LIMITS.cursorBytes)),
    );
  if (!equal(value.root, expected.root) || !equal(value.binding, expected.binding)) fail("changed");
  const canonical = encodeImportMappingProviderCursor(value);
  if (canonical.length !== bytes.length || !canonical.every((byte, i) => byte === bytes[i])) fail();
  return value;
}
export function beginImportMappingProvider(
  root: SourceImportRoot,
  binding: MappingVerificationBinding,
): ImportMappingProviderCursor {
  const value = ownedRoot(root, binding);
  return checked({
    format: "senlo-import-mapping-provider-v1",
    ...value,
    phase: value.root.source === "proton" ? "labels" : "items",
    ordinal: 0,
    ready: 0,
    rejected: 0,
    inventorySha256: ARCHIVE_V2_INVENTORY_START,
    labels: null,
    item: null,
  });
}
const SYSTEM_IDS = ["0", "1", "2", "3", "4", "6", "7", "8", "9", "10", "12"];
function finishItem(cursor: ImportMappingProviderCursor, issue: SourcePlanRecord["issue"]) {
  cursor.ordinal++;
  if (issue === null) cursor.ready++;
  else cursor.rejected++;
  cursor.item = null;
}
/** One parser byte budget, item admission, or bounded promotion page per call.
 * Spool writes are immutable; caller guards their ownership/revision. Cursor and
 * returned entries must commit together; retrying an old cursor replays facts. */
export async function stepImportMappingProvider(
  root: SourceImportRoot,
  binding: MappingVerificationBinding,
  saved: ImportMappingProviderCursor,
  ports: ImportMappingProviderPorts,
  options: { maxBytes?: number; maxStackOps?: number; signal?: AbortSignal } = {},
): Promise<{
  cursor: ImportMappingProviderCursor;
  entries: MappingVerificationIndexEntry[];
  done: boolean;
  discardMetadataItemId?: string;
}> {
  const state = decodeImportMappingProviderCursor(
      encodeImportMappingProviderCursor(saved),
      root,
      binding,
    ),
    signal = options.signal,
    maxBytes = options.maxBytes ?? IMPORT_MAPPING_PROVIDER_LIMITS.defaultBytes,
    maxStackOps = options.maxStackOps ?? 256;
  const readItem = ports.readItem.bind(ports),
    labelsFile = ports.labelsFile.bind(ports),
    readRange = ports.readRange.bind(ports),
    readPage = ports.readMetadataIdPage.bind(ports),
    spool = {
      insert: ports.spool.insert.bind(ports.spool),
      get: ports.spool.get.bind(ports.spool),
    };
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > IMPORT_MAPPING_PROVIDER_LIMITS.stepBytes ||
    !Number.isSafeInteger(maxStackOps) ||
    maxStackOps < 1 ||
    maxStackOps > 256
  )
    fail();
  current(signal);
  const entries: MappingVerificationIndexEntry[] = [];
  let discardMetadataItemId: string | undefined;
  function group(
    record: Pick<SourcePlanRecord, "folder" | "originFolder">,
    derived: { folder: string; originFolder: string },
  ) {
    if (record.folder !== derived.folder || record.originFolder !== derived.originFolder) fail();
    entries.push({
      kind: "group",
      value: { folder: record.folder, originFolder: record.originFolder },
    });
  }
  function result() {
    current(signal);
    if (entries.length > IMPORT_MAPPING_PROVIDER_LIMITS.entries) fail();
    const checkedEntries = entries.map((entry) => mappingVerificationIndexEntry.parse(entry));
    encodeArchiveMetadata(checkedEntries, IMPORT_MAPPING_PROVIDER_LIMITS.entryBytes);
    const cursor = decodeImportMappingProviderCursor(
      encodeImportMappingProviderCursor(state),
      state.root,
      state.binding,
    );
    return {
      cursor,
      entries: checkedEntries,
      done: cursor.phase === "done",
      ...(discardMetadataItemId ? { discardMetadataItemId } : {}),
    };
  }
  if (state.phase === "done") return result();
  if (state.phase === "labels") {
    if (!state.labels) {
      const supplied = await labelsFile();
      current(signal);
      if (!supplied) fail();
      const file = importMappingProviderFile.parse(supplied),
        expected = state.root.labels!;
      if (
        file.pathSha256 !== expected.pathSha256 ||
        file.size !== expected.size ||
        file.sha256 !== expected.sha256
      )
        fail("changed");
      state.labels = {
        file,
        parser: beginProtonLabelStream({ id: file.id, size: file.size, sha256: file.sha256 }),
      };
    }
    const value = state.labels,
      file = value.file;
    const parsed = await stepProtonLabelStream(
      { id: file.id, size: file.size, sha256: file.sha256 },
      value.parser as ProtonLabelCheckpoint,
      { spool, readRange: (start, end) => readRange(file, start, end) },
      { maxBytes, maxLabels: 8, maxStackOps, signal },
    );
    current(signal);
    value.parser = parsed.checkpoint;
    for (const label of parsed.labels)
      entries.push({
        kind: "label-definition",
        value: { ordinal: label.ordinal, label: label.label },
      });
    if (parsed.done) {
      state.labels = null;
      state.phase = "items";
    }
    return result();
  }
  if (!state.item) {
    if (state.ordinal === state.root.totalCount) {
      if (
        state.ready !== state.root.readyCount ||
        state.rejected !== state.root.rejectedCount ||
        state.inventorySha256 !== state.root.inventorySha256
      )
        fail();
      state.phase = "done";
      return result();
    }
    const row = await readItem(state.ordinal);
    current(signal);
    const itemId = id.parse(row.id),
      fingerprint = hash.parse(row.sha256),
      record = sourcePlanRecord.parse(row.record),
      encoded = encodeArchiveMetadata(record, SOURCE_PLAN_LIMITS.recordBytes);
    if (
      record.ordinal !== state.ordinal ||
      archiveSha256(encoded) !== fingerprint ||
      record.sourceKey !== archivePathKey(record.metadata?.path ?? record.filename)
    )
      fail("changed");
    state.inventorySha256 = archiveV2InventoryNext(
      state.inventorySha256,
      record.sourceKey,
      fingerprint,
    );
    if (state.root.source !== "proton") {
      if (record.metadata || row.metadataFile || !record.source) fail();
      if (state.root.source === "eml") {
        if (record.filename !== record.source.path || record.source.dialect !== null) fail();
      } else {
        const prefix = record.source.path + "/";
        if (!record.filename.startsWith(prefix) || record.source.dialect !== state.root.mboxDialect)
          fail();
        const suffix = record.filename.slice(prefix.length),
          number = suffix.endsWith(".eml") ? Number(suffix.slice(0, -4)) : NaN;
        if (
          !Number.isSafeInteger(number) ||
          number < 1 ||
          suffix !== String(number).padStart(8, "0") + ".eml"
        )
          fail();
      }
      group(record, fileFolder(record.filename, [], state.root.source));
      finishItem(state, record.issue);
      return result();
    }
    if (!record.metadata) {
      if (record.issue === null || row.metadataFile) fail();
      // An orphan EML has no metadata; the original planner uses Inbox rather
      // than inventing state from its physical folder name.
      group(record, { folder: "inbox", originFolder: "inbox" });
      finishItem(state, record.issue);
      return result();
    }
    if (!row.metadataFile) fail();
    const file = importMappingProviderFile.parse(row.metadataFile);
    if (
      file.pathSha256 !== archivePathKey(record.metadata.path) ||
      file.size !== record.metadata.size ||
      file.sha256 !== record.metadata.sha256
    )
      fail("changed");
    if (file.size > 32 * 1024 * 1024) {
      if (record.issue === null) fail();
      group(record, protonFolder([], []));
      finishItem(state, record.issue);
      return result();
    }
    state.item = {
      id: itemId,
      sha256: fingerprint,
      file,
      original: original.parse({
        issue: record.issue,
        folder: record.folder,
        originFolder: record.originFolder,
        unread: record.unread,
        starred: record.starred,
        labelCount: record.labelCount,
        labelsIncomplete: record.labelsIncomplete,
      }),
      mode: "parse",
      pages: 0,
      ids: 0,
      promotePage: 0,
      promotedIds: 0,
      idsSha256: "0".repeat(64),
      promotedSha256: "0".repeat(64),
      systemMask: 0,
      parser: beginProtonMetadataStream({ id: file.id, size: file.size, sha256: file.sha256 }),
    };
    return result();
  }
  const item = state.item;
  if (item.mode === "parse") {
    let parsed: Awaited<ReturnType<typeof stepProtonMetadataStream>>;
    try {
      parsed = await stepProtonMetadataStream(
        { id: item.file.id, size: item.file.size, sha256: item.file.sha256 },
        item.parser as ProtonMetadataCheckpoint,
        { spool, readRange: (start, end) => readRange(item.file, start, end) },
        { maxBytes, maxLabels: 8, maxStackOps, signal },
      );
    } catch (error) {
      current(signal);
      if (
        item.original.issue !== null &&
        error instanceof ProtonMetadataStreamError &&
        error.code === "invalid"
      ) {
        // Parsing never completed: even a previously emitted LabelID cannot
        // establish a role. This is the planner's fields=null fallback.
        group(item.original, protonFolder([], []));
        discardMetadataItemId = item.id;
        finishItem(state, item.original.issue);
        return result();
      }
      throw error;
    }
    current(signal);
    item.parser = parsed.checkpoint;
    if (parsed.labelIds.length) {
      const firstOrdinal = item.ids;
      for (const raw of parsed.labelIds) {
        if (raw.ordinal !== item.ids++) fail();
        const system = SYSTEM_IDS.indexOf(raw.id);
        if (system >= 0) item.systemMask |= 1 << system;
      }
      entries.push({
        kind: "metadata-id-page",
        value: {
          sourceItemId: item.id,
          sourceItemSha256: item.sha256,
          metadataFileId: item.file.id,
          metadataSha256: item.file.sha256,
          pageIndex: item.pages++,
          firstOrdinal,
          ids: parsed.labelIds.map((value) => value.id),
        },
      });
    }
    if (parsed.done) {
      const summary = parsed.summary;
      if (!summary) fail();
      if (summary.payload?.labelsOverflow) fail("unsupported");
      const valid =
        summary.version === 1 &&
        summary.presence.ID &&
        summary.presence.LabelIDs &&
        summary.payload?.ID !== undefined;
      // Syntactically parsed but semantically rejected metadata still supplied
      // the original planner's raw LabelIDs, independently of Version/WriterType.
      const rawIds = SYSTEM_IDS.filter((_, index) => (item.systemMask & (1 << index)) !== 0),
        role = protonFolder(rawIds, []);
      group(item.original, role);
      if (!valid) {
        if (item.original.issue === null) fail();
        // Drop only this step's provisional IDs, retaining its verified group.
        entries.splice(0, entries.length, entries.at(-1)!);
        discardMetadataItemId = item.id;
        finishItem(state, item.original.issue);
        return result();
      }
      if (summary.payload!.labelCount !== item.ids) fail();
      if (item.original.issue === null) {
        if (
          summary.payload!.WriterType !== 0 ||
          (summary.payload!.Unread === 1) !== item.original.unread ||
          rawIds.includes("10") !== item.original.starred ||
          summary.payload!.labelCount !== item.original.labelCount ||
          item.original.labelsIncomplete
        )
          fail();
      }
      item.mode = "promote";
      item.idsSha256 = parsed.checkpoint.labelsChainSha256;
      item.parser = null;
    }
    return result();
  }
  if (item.promotePage === item.pages) {
    if (item.promotedIds !== item.ids || item.promotedSha256 !== item.idsSha256) fail("changed");
    discardMetadataItemId = item.id;
    finishItem(state, item.original.issue);
    return result();
  }
  const supplied = await readPage({ sourceItemId: item.id, pageIndex: item.promotePage });
  current(signal);
  if (!supplied) fail();
  const page = mappingVerificationIndexEntry.parse(supplied);
  if (page.kind !== "metadata-id-page") fail();
  const value = page.value;
  if (
    value.sourceItemId !== item.id ||
    value.sourceItemSha256 !== item.sha256 ||
    value.metadataFileId !== item.file.id ||
    value.metadataSha256 !== item.file.sha256 ||
    value.pageIndex !== item.promotePage ||
    value.firstOrdinal !== item.promotedIds ||
    value.ids.length > item.ids - item.promotedIds
  )
    fail("changed");
  for (const labelId of value.ids) {
    if (!labelId) fail("unsupported");
    item.promotedSha256 = archiveSha256(
      encodeArchiveMetadata(
        {
          format: "senlo-proton-metadata-output-v1",
          previousSha256: item.promotedSha256,
          ordinal: item.promotedIds++,
          id: labelId,
        },
        IMPORT_MAPPING_PROVIDER_LIMITS.entryBytes,
      ),
    );
    entries.push({ kind: "label-used", value: { labelId } });
  }
  item.promotePage++;
  return result();
}
