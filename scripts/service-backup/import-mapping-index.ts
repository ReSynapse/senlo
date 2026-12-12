/** Independent Node-only index byte/ownership audit. Pending staged facts remain
 * unverified; active cursors require isolated restart/source replay. Recovery
 * preserves historical evidence and never grants publication authority. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { sourceFixtureMetadata } from "./source-fixture.ts";
import type { OfflineMappingObjectReader } from "./import-mapping-active.ts";
import {
  auditOfflineImportMappings,
  decodeOfflineMappingTree,
  offlineMappingBytes,
  offlineMappingRoot,
  offlineMappingSelectorHash,
  offlineMappingCatalogRecordSchema,
  offlineMappingRuleSchema,
} from "./import-mapping.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .max(8 * 1024 ** 4)
    .refine((n) => !Object.is(n, -0)),
  text = z.string().max(65536),
  folder = z.enum(["inbox", "sent", "drafts", "archive", "trash", "spam"]),
  origin = z.enum(["inbox", "sent", "drafts"]),
  field = z.enum(["folder", "category", "unread", "starred"]);
export const offlineMappingVerificationBinding = z
  .object({
    organizationId: z.string().min(1).max(512),
    reviewId: z.uuid(),
    sourceJournalId: z.uuid(),
    sourceRootSha256: hash,
    mappingRootSha256: hash,
  })
  .strict();
export type OfflineMappingVerificationBinding = z.output<typeof offlineMappingVerificationBinding>;
export const offlineMappingVerificationIndexEntry = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("group"),
      value: z.object({ originFolder: origin, folder }).strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("label-definition"),
      value: z
        .object({
          ordinal: count,
          label: z
            .object({
              ID: text.min(1),
              Name: text,
              ParentID: text.optional(),
              Path: text.optional(),
            })
            .strict(),
        })
        .strict(),
    })
    .strict(),
  z.object({ kind: z.literal("label-used"), value: z.object({ labelId: text }).strict() }).strict(),
  z
    .object({
      kind: z.literal("metadata-id-page"),
      value: z
        .object({
          sourceItemId: z.uuid(),
          sourceItemSha256: hash,
          metadataFileId: z.uuid(),
          metadataSha256: hash,
          pageIndex: count,
          firstOrdinal: count,
          ids: z.array(text).min(1).max(8),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("parser-spool"),
      value: z
        .object({
          key: z
            .string()
            .min(1)
            .max(240)
            .regex(/^[a-z0-9][a-z0-9/_.:-]*$/),
          payload: z
            .string()
            .max(16384)
            .refine((value) => {
              for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) > 255) return false;
              return true;
            }),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("catalog"),
      value: z
        .object({
          pageIndex: count,
          recordOffset: count.max(63),
          record: offlineMappingCatalogRecordSchema,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("rule-field"),
      value: z
        .object({
          pageIndex: count,
          recordOffset: count.max(63),
          field,
          rule: offlineMappingRuleSchema,
        })
        .strict(),
    })
    .strict(),
]);
export type OfflineMappingVerificationIndexEntry = z.output<
  typeof offlineMappingVerificationIndexEntry
>;
const frame = offlineMappingVerificationBinding
    .extend({
      format: z.literal("senlo-import-mapping-index-v1"),
      entry: offlineMappingVerificationIndexEntry,
    })
    .strict(),
  padded = (n: number) => String(n).padStart(16, "0"),
  sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex"),
  idHash = (value: string) => sha256(Buffer.from(value, "utf16le"));
function invalid(): never {
  throw new Error("invalid_mapping_verification_index");
}
const categoryProjection = (
  [
    ["category_id", 256],
    ["category_name", 160],
    ["category_description", 2000],
    ["category_color", 24],
  ] as const
)
  .map(
    ([column, maximum]) =>
      `CASE WHEN i.${column} IS NULL THEN NULL WHEN typeof(i.${column})='text' AND length(CAST(i.${column} AS BLOB))<=${maximum} THEN hex(CAST(i.${column} AS BLOB)) ELSE '!' END ${column}`,
  )
  .join(",");
function categoryText(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !/^(?:[0-9A-F]{2})*$/.test(value)) invalid();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    Buffer.from(value, "hex"),
  );
}
/** Exact schema/canonical bytes and denormalized keys only. A valid category
 * target digest, selector/source membership and global catalog completeness are
 * NOT inferred from a staged row, matching the guarded server storage codec. */
export function offlineMappingVerificationIndex(
  bytes: Uint8Array,
  expected: OfflineMappingVerificationBinding,
) {
  try {
    const binding = offlineMappingVerificationBinding.parse(expected),
      decoded = frame.parse(decodeOfflineMappingTree(bytes, 1048576));
    for (const key of Object.keys(binding) as (keyof OfflineMappingVerificationBinding)[])
      if (decoded[key] !== binding[key]) invalid();
    if (!sourceFixtureMetadata(decoded, 1048576).equals(bytes)) invalid();
    const entry = decoded.entry;
    let key: string,
      ordinal = 0,
      selectorSha256: string | null = null,
      actionField: string | null = null,
      whenOrigin: string | null = null,
      whenFolder: string | null = null;
    switch (entry.kind) {
      case "group":
        key = entry.value.originFolder + "/" + entry.value.folder;
        break;
      case "label-definition":
        key = idHash(entry.value.label.ID);
        ordinal = entry.value.ordinal;
        break;
      case "label-used":
        key = idHash(entry.value.labelId);
        break;
      case "metadata-id-page":
        key = entry.value.sourceItemId + "/" + padded(entry.value.pageIndex);
        ordinal = entry.value.pageIndex;
        break;
      case "parser-spool":
        key = entry.value.key;
        break;
      case "catalog":
        key = entry.value.record.selectorSha256;
        selectorSha256 = key;
        ordinal = entry.value.record.ordinal;
        break;
      case "rule-field": {
        const { rule, field } = entry.value;
        if (rule.action[field] === undefined) invalid();
        selectorSha256 = offlineMappingSelectorHash(
          { kind: "source-v2", rootSha256: binding.sourceRootSha256 },
          rule.selector,
        );
        ordinal = rule.ordinal;
        actionField = field;
        whenOrigin = rule.when.originFolder;
        whenFolder = rule.when.folder;
        key = [
          selectorSha256,
          field,
          whenOrigin ?? "any",
          whenFolder ?? "any",
          padded(ordinal),
        ].join("/");
        break;
      }
    }
    if (key.length > 256) invalid();
    const category =
      entry.kind === "rule-field" && entry.value.field === "category"
        ? entry.value.rule.action.category
        : undefined;
    const target = category?.kind === "set" ? category.target : null;
    return {
      entry,
      bytes,
      sha256: sha256(bytes),
      key,
      ordinal,
      selectorSha256,
      field: actionField,
      whenOrigin,
      whenFolder,
      categoryId: target?.id ?? null,
      categoryName: target?.name ?? null,
      categoryDescription: target?.description ?? null,
      categoryColor: target?.color ?? null,
    };
  } catch {
    return invalid();
  }
}

/** Declaration integrity, optional active replay, then one bounded index frame
 * at a time. Without an owned object reader, active state fails closed. */
export async function auditOfflineMappingVerificationIndexes(
  db: D1Database,
  held: () => Promise<void>,
  objects?: OfflineMappingObjectReader,
) {
  await auditOfflineImportMappings(
    db,
    held,
    objects
      ? async (row) => {
          const { auditOfflineActiveMapping } = await import("./import-mapping-active.ts");
          await auditOfflineActiveMapping(db, held, row, objects);
        }
      : undefined,
  );
  await held();
  if (
    await db
      .prepare(
        "SELECT i.id FROM import_mapping_index i LEFT JOIN import_mapping_review r ON r.id=i.review_id AND r.organization_id=i.organization_id WHERE r.id IS NULL LIMIT 1",
      )
      .first()
  )
    invalid();
  let after: string | undefined;
  while (true) {
    await held();
    const statement = db.prepare(
        `SELECT CAST(i._rowid_ AS TEXT) rid,i.id,i.organization_id,i.review_id,i.kind,i.data_key,i.ordinal,i.selector_sha256,i.field,i.when_origin,i.when_folder,${categoryProjection},i.sha256,i.inserted_revision,CASE WHEN typeof(i.bytes)='blob' AND length(i.bytes)<=1048576 THEN i.bytes ELSE NULL END bytes,r.source_journal_id,r.root_sha256,r.state,r.verification_revision,CASE WHEN typeof(r.root)='blob' AND length(r.root)<=16384 THEN r.root ELSE NULL END root FROM import_mapping_index i JOIN import_mapping_review r ON r.id=i.review_id AND r.organization_id=i.organization_id ${after === undefined ? "" : "WHERE i._rowid_>CAST(? AS INTEGER)"} ORDER BY i._rowid_ LIMIT 1`,
      ),
      row = await (after === undefined ? statement : statement.bind(after)).first<
        Record<string, unknown>
      >();
    if (!row) break;
    if (typeof row.rid !== "string") invalid();
    after = row.rid;
    try {
      const root = offlineMappingRoot(offlineMappingBytes(row.root)),
        binding = offlineMappingVerificationBinding.parse({
          organizationId: row.organization_id,
          reviewId: row.review_id,
          sourceJournalId: row.source_journal_id,
          sourceRootSha256: root.root.source.rootSha256,
          mappingRootSha256: row.root_sha256,
        }),
        decoded = offlineMappingVerificationIndex(offlineMappingBytes(row.bytes), binding);
      if (
        row.state !== "declared" ||
        root.root.source.kind !== "source-v2" ||
        root.sha256 !== row.root_sha256 ||
        row.id !== `${binding.reviewId}:${decoded.entry.kind}:${decoded.key}` ||
        row.kind !== decoded.entry.kind ||
        row.data_key !== decoded.key ||
        row.ordinal !== decoded.ordinal ||
        row.selector_sha256 !== decoded.selectorSha256 ||
        row.field !== decoded.field ||
        row.when_origin !== decoded.whenOrigin ||
        row.when_folder !== decoded.whenFolder ||
        categoryText(row.category_id) !== decoded.categoryId ||
        categoryText(row.category_name) !== decoded.categoryName ||
        categoryText(row.category_description) !== decoded.categoryDescription ||
        categoryText(row.category_color) !== decoded.categoryColor ||
        row.sha256 !== decoded.sha256 ||
        !Number.isSafeInteger(row.inserted_revision) ||
        Number(row.inserted_revision) < 1 ||
        Number(row.inserted_revision) > Number(row.verification_revision) + 1
      )
        invalid();
    } catch {
      invalid();
    }
  }
}
