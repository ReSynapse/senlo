/** Isolated Node semantic transition replay. Independent original-source and
 * current-category proof ports remain mandatory; no application imports. */
/** Bounded semantic verification of a declared source-v2 catalog and rule stream.
 * Facts remain provisional until done. Original-source and current-category
 * authority belong to the owned ports; this engine never publishes or imports. */
import { z } from "zod";
import { sourceFixtureMetadata as encodeArchiveMetadata } from "./source-fixture.ts";
import { decodeOfflineMappingTree as decodeArchiveMetadata } from "./import-mapping.ts";
import {
  IMPORT_MAPPING_LIMITS,
  IMPORT_MAPPING_ZERO_HASH,
  importMappingRoot,
  importMappingStreamSummary,
  type ImportMappingRoot,
  type ImportMappingCatalogRecord,
  type ImportMappingCategoryTarget,
  type ImportMappingStreamSummary,
} from "./mapping-replay-codecs.ts";
import {
  decodeImportMappingPage,
  encodeImportMappingPage,
  encodeImportMappingRoot,
  hashImportMappingPage,
  hashImportMappingRoot,
  checkImportMappingCatalogRecord,
  checkImportMappingRule,
  importMappingSelectorHash,
} from "./mapping-replay-codecs.ts";
import {
  offlineMappingVerificationBinding as mappingVerificationBinding,
  offlineMappingVerificationIndexEntry as mappingVerificationIndexEntry,
  type OfflineMappingVerificationBinding as MappingVerificationBinding,
  type OfflineMappingVerificationIndexEntry as MappingVerificationIndexEntry,
} from "./import-mapping-index.ts";
export const IMPORT_MAPPING_SEMANTICS_LIMITS = Object.freeze({
  cursorBytes: 16 * 1024,
  entries: 4,
  pageBytes: IMPORT_MAPPING_LIMITS.pageBytes,
});
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .refine((value) => !Object.is(value, -0));
const cursorSchema = z
  .object({
    format: z.literal("senlo-import-mapping-semantics-v1"),
    root: importMappingRoot,
    binding: mappingVerificationBinding,
    phase: z.enum(["catalog", "rules", "done"]),
    catalog: importMappingStreamSummary,
    rules: importMappingStreamSummary,
    recordOffset: count.max(63),
    pageSha256: hash.nullable(),
    previousCatalogSha256: z.union([z.literal(""), hash]),
    ruleFieldCount: count.max(IMPORT_MAPPING_LIMITS.logicalBytes * 4),
  })
  .strict();
export type ImportMappingSemanticsCursor = z.output<typeof cursorSchema>;
export interface ImportMappingSemanticsPorts {
  /** Exact immutable owned page bytes. Null at the declared boundary proves no extra page. */
  readPage(stream: "catalog" | "rules", index: number): Promise<Uint8Array | null>;
  /** Independently prove original group/provider/container membership. */
  proveCatalog(record: ImportMappingCatalogRecord): Promise<void>;
  /** Previously verified owned catalog index fact, not a declaration lookup. */
  readCatalog(
    selectorSha256: string,
  ): Promise<Extract<MappingVerificationIndexEntry, { kind: "catalog" }> | null>;
  /** Current exact owned definition equality. Equal-value ABA is intentionally allowed. */
  proveCategory(target: ImportMappingCategoryTarget): Promise<void>;
}
export class ImportMappingSemanticsError extends Error {
  constructor(readonly code: "invalid" | "changed") {
    super(
      code === "changed"
        ? "Import mapping verification identity or page changed."
        : "Import mapping catalog or rules are incomplete or inconsistent.",
    );
    this.name = "ImportMappingSemanticsError";
  }
}
function fail(code: ImportMappingSemanticsError["code"] = "invalid"): never {
  throw new ImportMappingSemanticsError(code);
}
function current(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Import mapping verification stopped."), { name: "AbortError" });
}
function bytesEqual(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
function equal(a: unknown, b: unknown) {
  return bytesEqual(
    encodeArchiveMetadata(a, IMPORT_MAPPING_LIMITS.pageBytes),
    encodeArchiveMetadata(b, IMPORT_MAPPING_LIMITS.pageBytes),
  );
}
function copy<T>(value: T): T {
  return decodeArchiveMetadata(
    encodeArchiveMetadata(value, IMPORT_MAPPING_LIMITS.pageBytes),
    IMPORT_MAPPING_LIMITS.pageBytes,
  ) as T;
}
function checkedRoot(value: ImportMappingRoot, input: MappingVerificationBinding) {
  const root = importMappingRoot.parse(value),
    binding = mappingVerificationBinding.parse(input);
  encodeImportMappingRoot(root);
  if (
    root.source.kind !== "source-v2" ||
    root.source.rootSha256 !== binding.sourceRootSha256 ||
    hashImportMappingRoot(root) !== binding.mappingRootSha256
  )
    fail("changed");
  return { root, binding };
}
function sameSummary(a: ImportMappingStreamSummary, b: ImportMappingStreamSummary) {
  return (
    a.records === b.records &&
    a.pages === b.pages &&
    a.bytes === b.bytes &&
    a.chainSha256 === b.chainSha256
  );
}
function within(a: ImportMappingStreamSummary, b: ImportMappingStreamSummary) {
  if (a.records > b.records || a.pages > b.pages || a.bytes > b.bytes) fail();
}
function checked(input: ImportMappingSemanticsCursor) {
  const value = cursorSchema.parse(input);
  checkedRoot(value.root, value.binding);
  within(value.catalog, value.root.catalog);
  within(value.rules, value.root.rules);
  if ((value.recordOffset === 0) !== (value.pageSha256 === null)) fail();
  if (value.phase === "catalog" && (value.rules.records !== 0 || value.ruleFieldCount !== 0))
    fail();
  if (value.phase !== "catalog" && !sameSummary(value.catalog, value.root.catalog)) fail();
  if (
    value.phase === "done" &&
    (!sameSummary(value.rules, value.root.rules) || value.recordOffset !== 0)
  )
    fail();
  const catalogRecords =
      value.catalog.records + (value.phase === "catalog" ? value.recordOffset : 0),
    ruleRecords = value.rules.records + (value.phase === "rules" ? value.recordOffset : 0);
  if (
    catalogRecords > value.root.catalog.records ||
    ruleRecords > value.root.rules.records ||
    (catalogRecords === 0) !== (value.previousCatalogSha256 === "") ||
    value.ruleFieldCount < ruleRecords ||
    value.ruleFieldCount > ruleRecords * 4
  )
    fail();
  return value;
}
export function encodeImportMappingSemanticsCursor(value: ImportMappingSemanticsCursor) {
  return encodeArchiveMetadata(checked(value), IMPORT_MAPPING_SEMANTICS_LIMITS.cursorBytes);
}
export function decodeImportMappingSemanticsCursor(
  bytes: Uint8Array,
  root: ImportMappingRoot,
  binding: MappingVerificationBinding,
) {
  const expected = checkedRoot(root, binding),
    value = checked(
      cursorSchema.parse(decodeArchiveMetadata(bytes, IMPORT_MAPPING_SEMANTICS_LIMITS.cursorBytes)),
    );
  if (!equal(value.root, expected.root) || !equal(value.binding, expected.binding)) fail("changed");
  if (!bytesEqual(bytes, encodeImportMappingSemanticsCursor(value))) fail();
  return value;
}
export function beginImportMappingSemantics(
  root: ImportMappingRoot,
  binding: MappingVerificationBinding,
): ImportMappingSemanticsCursor {
  const empty = (): ImportMappingStreamSummary => ({
    records: 0,
    pages: 0,
    bytes: 0,
    chainSha256: IMPORT_MAPPING_ZERO_HASH,
  });
  return checked({
    format: "senlo-import-mapping-semantics-v1",
    ...checkedRoot(root, binding),
    phase: "catalog",
    catalog: empty(),
    rules: empty(),
    recordOffset: 0,
    pageSha256: null,
    previousCatalogSha256: "",
    ruleFieldCount: 0,
  });
}
const FIELDS = ["folder", "category", "unread", "starred"] as const;
/** Process at most one record, re-reading and hashing its whole immutable page.
 * The caller commits emitted index facts and cursor atomically, never treating a
 * partial stream as selector/category/publication authority. */
export async function stepImportMappingSemantics(
  root: ImportMappingRoot,
  binding: MappingVerificationBinding,
  saved: ImportMappingSemanticsCursor,
  ports: ImportMappingSemanticsPorts,
  options: { signal?: AbortSignal } = {},
): Promise<{
  cursor: ImportMappingSemanticsCursor;
  entries: MappingVerificationIndexEntry[];
  done: boolean;
}> {
  const state = decodeImportMappingSemanticsCursor(
      encodeImportMappingSemanticsCursor(saved),
      root,
      binding,
    ),
    signal = options.signal,
    readPage = ports.readPage.bind(ports),
    proveCatalog = ports.proveCatalog.bind(ports),
    readCatalog = ports.readCatalog.bind(ports),
    proveCategory = ports.proveCategory.bind(ports);
  const entries: MappingVerificationIndexEntry[] = [];
  current(signal);
  function result() {
    current(signal);
    const cursor = decodeImportMappingSemanticsCursor(
      encodeImportMappingSemanticsCursor(state),
      state.root,
      state.binding,
    );
    return {
      cursor,
      entries: entries.map((entry) => mappingVerificationIndexEntry.parse(entry)),
      done: cursor.phase === "done",
    };
  }
  if (state.phase === "done") return result();
  const stream = state.phase,
    summary = state[stream],
    expected = state.root[stream],
    pageIndex = summary.pages;
  if (pageIndex === expected.pages) {
    if (state.recordOffset !== 0 || !sameSummary(summary, expected)) fail();
    const extra = await readPage(stream, pageIndex);
    current(signal);
    if (extra !== null) fail();
    state.phase = stream === "catalog" ? "rules" : "done";
    return result();
  }
  const supplied = await readPage(stream, pageIndex);
  current(signal);
  if (!(supplied instanceof Uint8Array) || supplied.length > IMPORT_MAPPING_LIMITS.pageBytes)
    fail();
  const bytes = supplied.slice(),
    page = decodeImportMappingPage(bytes),
    digest = hashImportMappingPage(bytes);
  if (!bytesEqual(bytes, encodeImportMappingPage(page))) fail();
  if (
    page.stream !== stream ||
    page.index !== pageIndex ||
    page.firstOrdinal !== summary.records ||
    page.previousSha256 !== summary.chainSha256 ||
    state.recordOffset >= page.records.length ||
    (state.pageSha256 !== null && state.pageSha256 !== digest)
  )
    fail("changed");
  if (
    summary.records + page.records.length > expected.records ||
    summary.bytes + bytes.length > expected.bytes
  )
    fail();
  const offset = state.recordOffset;
  if (page.stream === "catalog") {
    const record = checkImportMappingCatalogRecord(state.root.source, page.records[offset]!);
    if (record.selectorSha256 <= state.previousCatalogSha256) fail();
    await proveCatalog(copy(record));
    current(signal);
    entries.push({ kind: "catalog", value: { pageIndex, recordOffset: offset, record } });
    state.previousCatalogSha256 = record.selectorSha256;
  } else {
    const rule = checkImportMappingRule(state.root.source, page.records[offset]!),
      key = importMappingSelectorHash(state.root.source, rule.selector),
      supplied = await readCatalog(key);
    current(signal);
    if (!supplied) fail();
    const fact = mappingVerificationIndexEntry.parse(supplied);
    if (fact.kind !== "catalog") fail();
    const record = checkImportMappingCatalogRecord(state.root.source, fact.value.record);
    if (
      record.selectorSha256 !== key ||
      !equal(record.selector, rule.selector) ||
      record.ordinal >= state.root.catalog.records ||
      fact.value.pageIndex >= state.root.catalog.pages
    )
      fail();
    const category = rule.action.category;
    if (category?.kind === "set") {
      await proveCategory(copy(category.target));
      current(signal);
    }
    for (const field of FIELDS)
      if (rule.action[field] !== undefined)
        entries.push({
          kind: "rule-field",
          value: { pageIndex, recordOffset: offset, field, rule },
        });
    state.ruleFieldCount += entries.length;
  }
  state.recordOffset++;
  state.pageSha256 = digest;
  if (state.recordOffset === page.records.length) {
    state[stream] = importMappingStreamSummary.parse({
      records: summary.records + page.records.length,
      pages: summary.pages + 1,
      bytes: summary.bytes + bytes.length,
      chainSha256: digest,
    });
    state.recordOffset = 0;
    state.pageSha256 = null;
  }
  return result();
}
