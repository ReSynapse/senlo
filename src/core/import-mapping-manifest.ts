/** Bounded local declaration integrity. This is not source membership proof,
 * category authority, publication approval or an import side effect. */
import { ArchiveSha256, archiveSha256, ARCHIVE_CHUNK_BYTES } from "./archive-hash.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata, utf16Bytes } from "./archive-metadata.ts";
import { archiveSourcePath } from "./archive-selection.ts";
import {
  IMPORT_MAPPING_LIMITS,
  IMPORT_MAPPING_ZERO_HASH,
  importMappingSource,
  importMappingSelector,
  importMappingCategoryDefinition,
  importMappingCatalogRecord,
  importMappingRule,
  importMappingPage,
  importMappingRoot,
  importMappingStreamSummary,
  type ImportMappingSource,
  type ImportMappingSelector,
  type ImportMappingCatalogRecord,
  type ImportMappingRule,
  type ImportMappingPage,
  type ImportMappingRoot,
  type ImportMappingStreamSummary,
} from "./contracts/import-mapping.ts";

export interface ImportMappingEncodedPage {
  page: ImportMappingPage;
  bytes: Uint8Array;
  sha256: string;
}
/** Caller supplies a fresh disk-backed index and owns its disposal. Neither the
 * verifier nor this interface retains a mailbox-wide collection in memory. */
export interface ImportMappingCatalogIndex {
  insert(record: ImportMappingCatalogRecord): Promise<boolean>;
  get(selectorSha256: string): Promise<ImportMappingCatalogRecord | null>;
}
function invalid(): never {
  throw new Error("Import mapping declaration is inconsistent or exceeds its bound.");
}
function current(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Import mapping inspection stopped."), { name: "AbortError" });
}
function taggedHash(domain: string, bytes: Uint8Array) {
  const digest = new ArchiveSha256();
  try {
    digest.update(encodeArchiveMetadata({ domain }, 1024));
    for (let offset = 0; offset < bytes.length; offset += ARCHIVE_CHUNK_BYTES)
      digest.update(bytes.subarray(offset, offset + ARCHIVE_CHUNK_BYTES));
    return digest.digest();
  } finally {
    digest.destroy();
  }
}
export function importMappingSelectorHash(
  source: ImportMappingSource,
  selector: ImportMappingSelector,
) {
  return taggedHash(
    "senlo-import-mapping-selector-v1",
    encodeArchiveMetadata(
      {
        source: importMappingSource.parse(source),
        selector: importMappingSelector.parse(selector),
      },
      16 * 1024,
    ),
  );
}
export function categoryDefinitionHash(definition: {
  name: string;
  description: string;
  color: string;
}) {
  return taggedHash(
    "senlo-import-mapping-category-definition-v1",
    encodeArchiveMetadata(importMappingCategoryDefinition.parse(definition), 4096),
  );
}
export function encodeImportMappingRoot(root: ImportMappingRoot): Uint8Array {
  return encodeArchiveMetadata(importMappingRoot.parse(root), IMPORT_MAPPING_LIMITS.rootBytes);
}
export function decodeImportMappingRoot(bytes: Uint8Array): ImportMappingRoot {
  return importMappingRoot.parse(decodeArchiveMetadata(bytes, IMPORT_MAPPING_LIMITS.rootBytes));
}
export function hashImportMappingRoot(root: ImportMappingRoot) {
  return taggedHash("senlo-import-mapping-root-v1", encodeImportMappingRoot(root));
}
function checkPage(page: ImportMappingPage) {
  for (const [offset, record] of page.records.entries())
    if (record.ordinal !== page.firstOrdinal + offset || !Number.isSafeInteger(record.ordinal))
      invalid();
  return page;
}
export function encodeImportMappingPage(page: ImportMappingPage): Uint8Array {
  return encodeArchiveMetadata(
    checkPage(importMappingPage.parse(page)),
    IMPORT_MAPPING_LIMITS.pageBytes,
  );
}
export function decodeImportMappingPage(bytes: Uint8Array): ImportMappingPage {
  return checkPage(
    importMappingPage.parse(decodeArchiveMetadata(bytes, IMPORT_MAPPING_LIMITS.pageBytes)),
  );
}
export function hashImportMappingPage(page: ImportMappingPage | Uint8Array) {
  const bytes = page instanceof Uint8Array ? page : encodeImportMappingPage(page),
    checked = decodeImportMappingPage(bytes);
  return taggedHash("senlo-import-mapping-page-v1:" + checked.stream, bytes);
}
function compatible(source: ImportMappingSource, selector: ImportMappingSelector) {
  const portable =
    selector.kind === "portable-category" || selector.kind === "portable-folder-group";
  if (portable === (source.kind === "source-v2")) invalid();
}
/** Checks the typed record and exact witness digests, not retained source membership. */
export function checkImportMappingCatalogRecord(
  source: ImportMappingSource,
  value: ImportMappingCatalogRecord,
) {
  const record = importMappingCatalogRecord.parse(value),
    selector = record.selector,
    witness = record.witness;
  compatible(source, selector);
  if (record.selectorSha256 !== importMappingSelectorHash(source, selector)) invalid();
  if (selector.kind === "proton-label-id") {
    if (
      !witness ||
      !("labelId" in witness) ||
      archiveSha256(utf16Bytes(witness.labelId)) !== selector.labelIdSha256
    )
      invalid();
  } else if (selector.kind === "source-container") {
    if (!witness || !("path" in witness) || typeof witness.path !== "string") invalid();
    if (witness.path === "") {
      if (selector.mode !== "directory-subtree") invalid();
    } else if (archiveSourcePath(witness.path) !== witness.path) invalid();
    if (archiveSha256(utf16Bytes(witness.path)) !== selector.pathSha256) invalid();
  } else if (selector.kind === "portable-category") {
    if (
      !witness ||
      !("id" in witness) ||
      archiveSha256(utf16Bytes(witness.id)) !== selector.categoryIdSha256
    )
      invalid();
  }
  return record;
}
/** Checks rule syntax and frozen definition digests, not category ownership. */
export function checkImportMappingRule(source: ImportMappingSource, value: ImportMappingRule) {
  const rule = importMappingRule.parse(value);
  compatible(source, rule.selector);
  const category = rule.action.category;
  if (category?.kind === "set") {
    const { name, description, color, definitionSha256 } = category.target;
    if (categoryDefinitionHash({ name, description, color }) !== definitionSha256) invalid();
  }
  return rule;
}
/** Summary accepts pages in sequence and retains only counters/the chain tip. */
export function createImportMappingStreamSummary(stream: ImportMappingPage["stream"]) {
  let summary: ImportMappingStreamSummary = {
      records: 0,
      pages: 0,
      bytes: 0,
      chainSha256: IMPORT_MAPPING_ZERO_HASH,
    },
    failed = false;
  return {
    accept(bytes: Uint8Array): ImportMappingPage {
      if (failed) invalid();
      try {
        const page = decodeImportMappingPage(bytes);
        if (
          page.stream !== stream ||
          page.index !== summary.pages ||
          page.firstOrdinal !== summary.records ||
          page.previousSha256 !== summary.chainSha256
        )
          invalid();
        summary = importMappingStreamSummary.parse({
          records: summary.records + page.records.length,
          pages: summary.pages + 1,
          bytes: summary.bytes + bytes.byteLength,
          chainSha256: hashImportMappingPage(bytes),
        });
        return page;
      } catch (error) {
        failed = true;
        throw error;
      }
    },
    finish(): ImportMappingStreamSummary {
      if (failed) invalid();
      return { ...summary };
    },
  };
}

/** At most one page and the next bounded record are live. Ordinals must already
 * express reviewed order; catalog identity order is checked, never rewritten. */
export async function* packImportMappingPages(options: {
  source: ImportMappingSource;
  stream: ImportMappingPage["stream"];
  records: AsyncIterable<ImportMappingCatalogRecord | ImportMappingRule>;
  signal?: AbortSignal;
}): AsyncGenerator<ImportMappingEncodedPage, ImportMappingStreamSummary> {
  const source = importMappingSource.parse(options.source),
    summary = createImportMappingStreamSummary(options.stream);
  let records: (ImportMappingCatalogRecord | ImportMappingRule)[] = [],
    ordinal = 0,
    previousCatalog = "";
  function page() {
    const state = summary.finish();
    return importMappingPage.parse({
      format: "senlo-import-mapping-page-v1",
      stream: options.stream,
      index: state.pages,
      firstOrdinal: state.records,
      previousSha256: state.chainSha256,
      records,
    });
  }
  function flush(): ImportMappingEncodedPage {
    const value = page(),
      bytes = encodeImportMappingPage(value);
    summary.accept(bytes);
    records = [];
    return { page: value, bytes, sha256: hashImportMappingPage(bytes) };
  }
  current(options.signal);
  for await (const input of options.records) {
    current(options.signal);
    const record =
      options.stream === "catalog"
        ? checkImportMappingCatalogRecord(source, input as ImportMappingCatalogRecord)
        : checkImportMappingRule(source, input as ImportMappingRule);
    if (record.ordinal !== ordinal++) invalid();
    if (options.stream === "catalog") {
      const key = (record as ImportMappingCatalogRecord).selectorSha256;
      if (key <= previousCatalog) invalid();
      previousCatalog = key;
    }
    if (records.length === IMPORT_MAPPING_LIMITS.pageRecords) {
      yield flush();
      current(options.signal);
    }
    records.push(record);
    try {
      encodeImportMappingPage(page());
    } catch (error) {
      if (records.length === 1) throw error;
      records.pop();
      yield flush();
      current(options.signal);
      records.push(record);
      encodeImportMappingPage(page());
    }
  }
  current(options.signal);
  if (records.length) yield flush();
  current(options.signal);
  return summary.finish();
}

/** Verifies complete local streams against a declared root using caller-owned
 * scratch lookup. It does not trust a declaration as verified provider evidence. */
export async function verifyImportMappingManifest(
  value: ImportMappingRoot,
  streams: { catalog: AsyncIterable<Uint8Array>; rules: AsyncIterable<Uint8Array> },
  options: { catalogIndex: ImportMappingCatalogIndex; signal?: AbortSignal },
): Promise<void> {
  const root = decodeImportMappingRoot(encodeImportMappingRoot(value)),
    catalog = createImportMappingStreamSummary("catalog"),
    rules = createImportMappingStreamSummary("rules");
  let previousCatalog = "";
  function withinDeclared(
    actual: ImportMappingStreamSummary,
    expected: ImportMappingStreamSummary,
  ) {
    if (
      actual.records > expected.records ||
      actual.pages > expected.pages ||
      actual.bytes > expected.bytes
    )
      invalid();
  }
  current(options.signal);
  for await (const bytes of streams.catalog) {
    current(options.signal);
    const page = catalog.accept(bytes);
    withinDeclared(catalog.finish(), root.catalog);
    if (page.stream !== "catalog") invalid();
    for (const input of page.records) {
      const record = checkImportMappingCatalogRecord(root.source, input);
      if (record.selectorSha256 <= previousCatalog) invalid();
      previousCatalog = record.selectorSha256;
      if (!(await options.catalogIndex.insert(record))) invalid();
      current(options.signal);
    }
  }
  if (JSON.stringify(catalog.finish()) !== JSON.stringify(root.catalog)) invalid();
  for await (const bytes of streams.rules) {
    current(options.signal);
    const page = rules.accept(bytes);
    withinDeclared(rules.finish(), root.rules);
    if (page.stream !== "rules") invalid();
    for (const input of page.records) {
      const rule = checkImportMappingRule(root.source, input),
        key = importMappingSelectorHash(root.source, rule.selector),
        found = await options.catalogIndex.get(key);
      current(options.signal);
      if (!found) invalid();
      const record = checkImportMappingCatalogRecord(root.source, found);
      if (
        record.selectorSha256 !== key ||
        importMappingSelectorHash(root.source, record.selector) !== key
      )
        invalid();
    }
  }
  current(options.signal);
  if (JSON.stringify(rules.finish()) !== JSON.stringify(root.rules)) invalid();
}
