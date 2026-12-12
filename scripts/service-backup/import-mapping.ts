/** Independent offline declaration integrity. No application imports or publication authority. */
import { createHash } from "node:crypto";
import { sourceFixtureMetadata } from "./source-fixture.ts";
import { offlineSourceRootHash } from "./source-profile.ts";
import { z } from "zod";
const folderSchema = z.enum(["inbox", "sent", "drafts", "archive", "trash", "spam"]);
const SOURCE_FOLDER_GROUPS = [
  { originFolder: "inbox", from: "inbox", targets: ["inbox", "archive", "trash"] },
  { originFolder: "inbox", from: "archive", targets: ["inbox", "archive", "trash"] },
  { originFolder: "inbox", from: "spam", targets: ["spam", "trash"] },
  { originFolder: "inbox", from: "trash", targets: ["trash"] },
  ...["sent", "drafts"].flatMap((originFolder) =>
    [originFolder, "archive", "trash"].map((from) => ({
      originFolder,
      from,
      targets: [originFolder, "archive", "trash"],
    })),
  ),
];

const IMPORT_MAPPING_LIMITS = Object.freeze({
  pageBytes: 1024 * 1024,
  pageRecords: 64,
  rootBytes: 16 * 1024,
  logicalBytes: 8 * 1024 ** 4,
  witnessCodeUnits: 65536,
});
const IMPORT_MAPPING_ZERO_HASH = "0".repeat(64);
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .max(IMPORT_MAPPING_LIMITS.logicalBytes)
    .refine((value) => !Object.is(value, -0), "Use canonical nonnegative counts."),
  origin = z.enum(["inbox", "sent", "drafts"]),
  witnessText = z.string().max(IMPORT_MAPPING_LIMITS.witnessCodeUnits);

const importMappingSource = z
  .object({ kind: z.enum(["source-v2", "portable-v1", "portable-v2"]), rootSha256: hash })
  .strict();
const sourceFolder = z
    .object({ kind: z.literal("source-folder-group"), originFolder: origin, folder: folderSchema })
    .strict(),
  protonLabel = z
    .object({ kind: z.literal("proton-label-id"), labelsSha256: hash, labelIdSha256: hash })
    .strict(),
  container = z
    .object({
      kind: z.literal("source-container"),
      mode: z.enum(["exact-file", "directory-subtree"]),
      pathSha256: hash,
    })
    .strict(),
  portableCategory = z
    .object({ kind: z.literal("portable-category"), categoryIdSha256: hash })
    .strict(),
  portableFolder = z
    .object({
      kind: z.literal("portable-folder-group"),
      originFolder: origin,
      folder: folderSchema,
    })
    .strict();
const importMappingSelector = z.discriminatedUnion("kind", [
  sourceFolder,
  protonLabel,
  container,
  portableCategory,
  portableFolder,
]);
const importMappingCategoryDefinition = z
  .object({
    name: z.string().min(1).max(40),
    description: z.string().max(500),
    color: z.enum(["sage", "blue", "amber", "rose", "violet"]),
  })
  .strict();
const importMappingCategoryTarget = importMappingCategoryDefinition
  .extend({ id: z.string().min(1).max(64), definitionSha256: hash })
  .strict();
const preserve = z.object({ kind: z.literal("preserve") }).strict();
const importMappingRule = z
  .object({
    ordinal: count,
    selector: importMappingSelector,
    when: z.object({ originFolder: origin.nullable(), folder: folderSchema.nullable() }).strict(),
    action: z
      .object({
        folder: z
          .discriminatedUnion("kind", [
            preserve,
            z.object({ kind: z.literal("set"), value: folderSchema }).strict(),
          ])
          .optional(),
        category: z
          .discriminatedUnion("kind", [
            preserve,
            z.object({ kind: z.literal("clear") }).strict(),
            z.object({ kind: z.literal("set"), target: importMappingCategoryTarget }).strict(),
          ])
          .optional(),
        unread: z.enum(["preserve", "read", "unread"]).optional(),
        starred: z.enum(["preserve", "starred", "unstarred"]).optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((rule, context) => {
    if (!Object.values(rule.action).some((value) => value !== undefined))
      context.addIssue({ code: "custom", message: "An import rule needs an explicit action." });
    if (rule.action.folder?.kind !== "set") return;
    const group = SOURCE_FOLDER_GROUPS.find(
      (group) => group.originFolder === rule.when.originFolder && group.from === rule.when.folder,
    );
    if (!group || !(group.targets as readonly string[]).includes(rule.action.folder.value))
      context.addIssue({
        code: "custom",
        message: "Folder actions must preserve the original role.",
      });
  });

/** Witnesses preserve exact strings. Provider Type semantics and source membership
 * must be independently verified against retained bytes by the future backend. */
const importMappingCatalogRecord = z
  .object({
    ordinal: count,
    selectorSha256: hash,
    selector: importMappingSelector,
    witness: z.union([
      z.null(),
      z
        .object({
          labelId: witnessText.min(1),
          name: witnessText.nullable(),
          parentId: witnessText.nullable(),
          path: witnessText.nullable(),
        })
        .strict(),
      z.object({ path: witnessText }).strict(),
      z
        .object({
          id: witnessText.min(1),
          name: witnessText,
          description: witnessText,
          color: witnessText,
        })
        .strict(),
    ]),
  })
  .strict()
  .superRefine((record, context) => {
    const witness = record.witness,
      kind = record.selector.kind;
    if (
      (kind === "proton-label-id" && (!witness || !("labelId" in witness))) ||
      (kind === "source-container" && (!witness || !("path" in witness) || "labelId" in witness)) ||
      (kind === "portable-category" && (!witness || !("id" in witness))) ||
      ((kind === "source-folder-group" || kind === "portable-folder-group") && witness !== null)
    )
      context.addIssue({ code: "custom", message: "Selector witness does not match its kind." });
  });

const pageHeader = z
  .object({
    format: z.literal("senlo-import-mapping-page-v1"),
    index: count,
    firstOrdinal: count,
    previousSha256: hash,
  })
  .strict();
const importMappingPage = z.discriminatedUnion("stream", [
  pageHeader
    .extend({
      stream: z.literal("catalog"),
      records: z.array(importMappingCatalogRecord).min(1).max(IMPORT_MAPPING_LIMITS.pageRecords),
    })
    .strict(),
  pageHeader
    .extend({
      stream: z.literal("rules"),
      records: z.array(importMappingRule).min(1).max(IMPORT_MAPPING_LIMITS.pageRecords),
    })
    .strict(),
]);
const importMappingStreamSummary = z
  .object({ records: count, pages: count, bytes: count, chainSha256: hash })
  .strict()
  .superRefine((summary, context) => {
    if (
      (summary.records === 0
        ? summary.pages !== 0 ||
          summary.bytes !== 0 ||
          summary.chainSha256 !== IMPORT_MAPPING_ZERO_HASH
        : summary.pages < Math.ceil(summary.records / IMPORT_MAPPING_LIMITS.pageRecords) ||
          summary.pages > summary.records ||
          summary.bytes < summary.pages ||
          summary.chainSha256 === IMPORT_MAPPING_ZERO_HASH) ||
      summary.bytes > summary.pages * IMPORT_MAPPING_LIMITS.pageBytes
    )
      context.addIssue({ code: "custom", message: "Mapping stream accounting is inconsistent." });
  });
const importMappingRoot = z
  .object({
    format: z.literal("senlo-import-mapping-v1"),
    encoding: z.literal("typed-tree-v1"),
    source: importMappingSource,
    precedence: z.literal("first-match-per-field-v1"),
    policy: z.literal("mail-import-projection-v1"),
    catalog: importMappingStreamSummary,
    rules: importMappingStreamSummary,
  })
  .strict()
  .superRefine((root, context) => {
    if (root.catalog.bytes + root.rules.bytes > IMPORT_MAPPING_LIMITS.logicalBytes)
      context.addIssue({
        code: "custom",
        message: "Mapping declaration exceeds its total byte bound.",
      });
  });

/** Shared only within the independent offline operator; never app imports. */
export const offlineMappingCatalogRecordSchema = importMappingCatalogRecord;
export const offlineMappingRuleSchema = importMappingRule;
export function offlineMappingSelectorHash(
  source: z.output<typeof importMappingSource>,
  selector: z.output<typeof importMappingSelector>,
) {
  return tagged(
    "senlo-import-mapping-selector-v1",
    sourceFixtureMetadata(
      {
        source: importMappingSource.parse(source),
        selector: importMappingSelector.parse(selector),
      },
      16384,
    ),
  );
}

function invalid(): never {
  throw new Error("invalid_import_mapping_declaration");
}
/** The same bounded typed-tree wire format, independently decoded in Node.
 * It preserves UTF-16 code units and rejects noncanonical keys/trailing data. */
export function decodeOfflineMappingTree(bytes: Uint8Array, maximum: number): unknown {
  if (!(bytes instanceof Uint8Array) || bytes.length > maximum) invalid();
  const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0,
    nodes = 0,
    containers = 0;
  function need(n: number) {
    if (!Number.isSafeInteger(n) || n < 0 || offset + n > input.length) invalid();
  }
  function length() {
    need(4);
    const n = input.readUInt32LE(offset);
    offset += 4;
    return n;
  }
  function read(depth: number, key = false): unknown {
    if (++nodes > 300000 || depth > 16) invalid();
    need(1);
    const tag = input[offset++];
    if (tag === 0) return null;
    if (tag === 1 || tag === 2) return tag === 2;
    if (tag === 3) {
      need(8);
      const n = input.readDoubleLE(offset);
      offset += 8;
      if (!Number.isFinite(n)) invalid();
      return n;
    }
    if (tag === 4) {
      const n = length();
      if (key && n > 64) invalid();
      need(n * 2);
      const value = input.toString("utf16le", offset, offset + n * 2);
      offset += n * 2;
      return value;
    }
    if (tag !== 5 && tag !== 6) invalid();
    if (++containers > 4096) invalid();
    const n = length();
    if (tag === 5) {
      if (n > 300000 - nodes || n > input.length - offset) invalid();
      const result: unknown[] = [];
      for (let i = 0; i < n; i++) result.push(read(depth + 1));
      return result;
    }
    if (n > 64 || n * 2 > 300000 - nodes || n * 6 > input.length - offset) invalid();
    const result: Record<string, unknown> = {};
    let previous: string | undefined;
    for (let i = 0; i < n; i++) {
      const name = read(depth + 1, true);
      if (typeof name !== "string" || (previous !== undefined && name <= previous)) invalid();
      previous = name;
      Object.defineProperty(result, name, {
        value: read(depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  }
  const result = read(0);
  if (offset !== input.length) invalid();
  return result;
}
function tagged(domain: string, bytes: Uint8Array) {
  return createHash("sha256")
    .update(sourceFixtureMetadata({ domain }, 1024))
    .update(bytes)
    .digest("hex");
}
export function offlineMappingRoot(bytes: Uint8Array) {
  try {
    const root = importMappingRoot.parse(
      decodeOfflineMappingTree(bytes, IMPORT_MAPPING_LIMITS.rootBytes),
    );
    const canonical = sourceFixtureMetadata(root, IMPORT_MAPPING_LIMITS.rootBytes);
    if (!canonical.equals(bytes)) invalid();
    return { root, sha256: tagged("senlo-import-mapping-root-v1", bytes) };
  } catch {
    return invalid();
  }
}
export function offlineMappingPage(bytes: Uint8Array) {
  try {
    const page = importMappingPage.parse(
      decodeOfflineMappingTree(bytes, IMPORT_MAPPING_LIMITS.pageBytes),
    );
    for (const [offset, record] of page.records.entries())
      if (record.ordinal !== page.firstOrdinal + offset || !Number.isSafeInteger(record.ordinal))
        invalid();
    if (!sourceFixtureMetadata(page, IMPORT_MAPPING_LIMITS.pageBytes).equals(bytes)) invalid();
    return { page, sha256: tagged("senlo-import-mapping-page-v1:" + page.stream, bytes) };
  } catch {
    return invalid();
  }
}
/** D1 projects BLOBs as byte arrays; Node SQLite uses offset Uint8Array views.
 * Never use a pooled Buffer's backing .buffer without its exact extent. */
export function offlineMappingBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (
    Array.isArray(value) &&
    value.length <= IMPORT_MAPPING_LIMITS.pageBytes &&
    value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
  )
    return Uint8Array.from(value);
  return invalid();
}

const progress = z
  .object({ pages: count, records: count, bytes: count, chainSha256: hash })
  .strict();
const storedReview = z.object({
  id: z.uuid(),
  organization_id: z.string().min(1),
  source_journal_id: z.string().min(1).max(64),
  root_sha256: hash,
  state: z.enum(["uploading", "declared", "retired"]),
  revision: count,
  created_at: z.iso.datetime(),
  catalog_pages: count,
  catalog_records: count,
  catalog_bytes: count,
  catalog_chain: hash,
  rules_pages: count,
  rules_records: count,
  rules_bytes: count,
  rules_chain: hash,
});
type Summary = z.output<typeof importMappingStreamSummary>;
const sourceCount = z.number().int().nonnegative().safe(),
  sourceRoot = z
    .object({
      format: z.literal("senlo-source-plan-v2"),
      source: z.enum(["proton", "eml", "mbox"]),
      totalCount: sourceCount.positive().max(1000000),
      readyCount: sourceCount.max(1000000),
      rejectedCount: sourceCount.max(1000000),
      unrecognizedCount: sourceCount.max(4000000),
      sourceFileCount: sourceCount.positive().max(4000000),
      sourceBytes: sourceCount.max(8 * 1024 ** 4),
      sourceFilesSha256: hash,
      inventorySha256: hash,
      mboxDialect: z.enum(["mboxrd", "mboxo"]).nullable(),
      labels: z
        .object({ pathSha256: hash, size: sourceCount.max(32 * 1024 * 1024), sha256: hash })
        .strict()
        .nullable(),
    })
    .strict()
    .superRefine((s, ctx) => {
      if (
        s.readyCount + s.rejectedCount !== s.totalCount ||
        s.unrecognizedCount > s.sourceFileCount ||
        (s.source === "mbox") !== (s.mboxDialect !== null) ||
        (s.source === "proton") !== (s.labels !== null)
      )
        ctx.addIssue({ code: "custom", message: "Invalid source accounting." });
    });
export {
  importMappingSource as offlineMappingSourceSchema,
  importMappingSelector as offlineMappingSelectorSchema,
  importMappingCategoryDefinition as offlineMappingCategoryDefinitionSchema,
  importMappingCategoryTarget as offlineMappingCategoryTargetSchema,
  sourceRoot as offlineMappingSourceRootSchema,
  importMappingRoot as offlineMappingRootSchema,
  importMappingStreamSummary as offlineMappingStreamSummarySchema,
  IMPORT_MAPPING_LIMITS,
  IMPORT_MAPPING_ZERO_HASH,
};
function zero(): Summary {
  return { pages: 0, records: 0, bytes: 0, chainSha256: IMPORT_MAPPING_ZERO_HASH };
}
function same(a: Summary, b: Summary) {
  return (
    a.pages === b.pages &&
    a.records === b.records &&
    a.bytes === b.bytes &&
    a.chainSha256 === b.chainSha256
  );
}
/** One root or one page is read at a time. SQL length/type projections reject
 * oversized cells before transferring their contents. This verifies durable
 * declarations only: selector membership/earliest winners/category authority
 * remain deliberately unclaimed, just as in the server journal. */
export async function auditOfflineImportMappings(
  db: D1Database,
  held: () => Promise<void>,
  active?: (row: Record<string, unknown>) => Promise<void>,
) {
  await held();
  if (
    await db
      .prepare(
        "SELECT p.id FROM import_mapping_page p LEFT JOIN import_mapping_review r ON r.id=p.review_id AND r.organization_id=p.organization_id WHERE r.id IS NULL OR typeof(p.page_index)!='integer' OR p.page_index<0 OR p.stream NOT IN ('catalog','rules') LIMIT 1",
      )
      .first()
  )
    invalid();
  let after: string | undefined;
  while (true) {
    await held();
    const statement = db.prepare(
      `SELECT CAST(r._rowid_ AS TEXT) rid,r.id,r.organization_id,r.source_journal_id,r.root_sha256,r.state,r.revision,r.created_at,r.verification_state,r.verification_revision,r.verification_cursor IS NULL verification_cursor_null,CASE WHEN typeof(r.verification_cursor)='blob' AND length(r.verification_cursor)<=1048576 THEN r.verification_cursor ELSE NULL END verification_cursor,r.catalog_pages,r.catalog_records,r.catalog_bytes,r.catalog_chain,r.rules_pages,r.rules_records,r.rules_bytes,r.rules_chain,CASE WHEN typeof(r.root)='blob' AND length(r.root)<=16384 THEN r.root ELSE NULL END root,s.id source_id,b.id box_id,s.state source_state,s.items_state,CASE WHEN typeof(s.root)='text' AND length(CAST(s.root AS BLOB))<=65536 THEN s.root ELSE NULL END source_root,s.verified_files,s.verified_bytes,s.inventory_hash,s.verified_items,s.ready_items,s.rejected_items,s.items_hash FROM import_mapping_review r LEFT JOIN mail_source_job s ON s.id=r.source_journal_id AND s.organization_id=r.organization_id LEFT JOIN mailbox b ON b.id=s.mailbox_id AND b.organization_id=r.organization_id ${after === undefined ? "" : "WHERE r._rowid_>CAST(? AS INTEGER)"} ORDER BY r._rowid_ LIMIT 1`,
    );
    const input = await (after === undefined ? statement : statement.bind(after)).first<
      Record<string, unknown>
    >();
    if (!input) break;
    if (typeof input.rid !== "string") invalid();
    after = input.rid;
    if (
      !Number.isSafeInteger(input.verification_revision) ||
      Number(input.verification_revision) < 0 ||
      Object.is(input.verification_revision, -0) ||
      !["pending", "verifying", "verified"].includes(String(input.verification_state))
    )
      invalid();
    // Retiring fences old verifier continuations with a new revision, while
    // removing its cursor/index rows. That inert tombstone is restorable.
    // An independent caller must replay every active private cursor. The base
    // declaration-only entry point fails closed without that proof callback.
    const activeState =
      input.verification_state !== "pending" ||
      input.verification_cursor_null !== 1 ||
      (input.state !== "retired" && input.verification_revision !== 0);
    if (activeState && !active) throw new Error("unsupported_mapping_verification_state");
    try {
      const row = storedReview.parse(input),
        { root, sha256 } = offlineMappingRoot(offlineMappingBytes(input.root));
      if (
        sha256 !== row.root_sha256 ||
        !input.source_id ||
        !input.box_id ||
        input.source_state !== "source_verified" ||
        input.items_state !== "verified" ||
        typeof input.source_root !== "string" ||
        root.source.kind !== "source-v2" ||
        root.source.rootSha256 !== offlineSourceRootHash(input.source_root)
      )
        invalid();
      const source = sourceRoot.parse(JSON.parse(input.source_root));
      if (
        source.format !== "senlo-source-plan-v2" ||
        input.verified_files !== source.sourceFileCount ||
        input.verified_bytes !== source.sourceBytes ||
        input.inventory_hash !== source.sourceFilesSha256 ||
        input.verified_items !== source.totalCount ||
        input.ready_items !== source.readyCount ||
        input.rejected_items !== source.rejectedCount ||
        input.items_hash !== source.inventorySha256
      )
        invalid();
      let totalPages = 0;
      for (const stream of ["catalog", "rules"] as const) {
        const actual = zero(),
          expected = root[stream];
        let previousRevision = 0;
        while (true) {
          await held();
          const saved = await db
            .prepare(
              "SELECT id,organization_id,review_id,stream,page_index,sha256,inserted_revision,CASE WHEN typeof(bytes)='blob' AND length(bytes)<=1048576 THEN bytes ELSE NULL END bytes FROM import_mapping_page WHERE review_id=? AND stream=? AND page_index>=? ORDER BY page_index LIMIT 1",
            )
            .bind(row.id, stream, actual.pages)
            .first<Record<string, unknown>>();
          if (!saved) break;
          const bytes = offlineMappingBytes(saved.bytes),
            { page, sha256: pageHash } = offlineMappingPage(bytes);
          if (
            row.state === "retired" ||
            saved.id !== `${row.id}:${stream}:${actual.pages}` ||
            saved.organization_id !== row.organization_id ||
            saved.review_id !== row.id ||
            saved.stream !== stream ||
            saved.page_index !== actual.pages ||
            page.stream !== stream ||
            page.index !== actual.pages ||
            page.firstOrdinal !== actual.records ||
            page.previousSha256 !== actual.chainSha256 ||
            saved.sha256 !== pageHash ||
            !Number.isSafeInteger(saved.inserted_revision) ||
            Number(saved.inserted_revision) <= previousRevision ||
            Number(saved.inserted_revision) > row.revision
          )
            invalid();
          previousRevision = Number(saved.inserted_revision);
          actual.pages++;
          actual.records += page.records.length;
          actual.bytes += bytes.length;
          actual.chainSha256 = pageHash;
          if (
            actual.pages > expected.pages ||
            actual.records > expected.records ||
            actual.bytes > expected.bytes
          )
            invalid();
        }
        if (
          !same(
            actual,
            progress.parse({
              pages: row[`${stream}_pages`],
              records: row[`${stream}_records`],
              bytes: row[`${stream}_bytes`],
              chainSha256: row[`${stream}_chain`],
            }),
          )
        )
          invalid();
        if (
          row.state !== "retired" &&
          (actual.pages === expected.pages
            ? !same(actual, expected)
            : actual.records >= expected.records || actual.bytes >= expected.bytes)
        )
          invalid();
        totalPages += actual.pages;
      }
      if (row.state === "retired") {
        if (totalPages !== 0 || row.revision > root.catalog.pages + root.rules.pages + 1) invalid();
      } else {
        if (
          row.revision !== totalPages ||
          (row.state === "declared") !==
            (row.catalog_pages === root.catalog.pages && row.rules_pages === root.rules.pages)
        )
          invalid();
        const revisions = await db
          .prepare(
            "SELECT count(DISTINCT inserted_revision) n FROM import_mapping_page WHERE review_id=?",
          )
          .bind(row.id)
          .first<{ n: number }>();
        if (revisions?.n !== totalPages) invalid();
      }
      if (
        await db
          .prepare(
            "SELECT id FROM import_mapping_page WHERE review_id=? AND stream NOT IN ('catalog','rules') LIMIT 1",
          )
          .bind(row.id)
          .first()
      )
        invalid();
      if (activeState) await active!(input);
    } catch {
      invalid();
    }
  }
}
