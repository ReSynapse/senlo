/** Immutable derived facts. These codecs bind bytes; ownership and semantic
 * provenance still belong to the independent server verifier. */
import { z } from "zod";
import { archiveSha256 } from "./archive-hash.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata, utf16Bytes } from "./archive-metadata.ts";
import {
  importMappingCatalogRecord,
  importMappingRule,
  IMPORT_MAPPING_LIMITS,
} from "./contracts/import-mapping.ts";
import { importMappingSelectorHash } from "./import-mapping-manifest.ts";
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .max(IMPORT_MAPPING_LIMITS.logicalBytes)
    .refine((n) => !Object.is(n, -0)),
  text = z.string().max(65536),
  folder = z.enum(["inbox", "sent", "drafts", "archive", "trash", "spam"]),
  origin = z.enum(["inbox", "sent", "drafts"]),
  field = z.enum(["folder", "category", "unread", "starred"]);
export const mappingVerificationBinding = z
  .object({
    organizationId: z.string().min(1).max(512),
    reviewId: z.uuid(),
    sourceJournalId: z.uuid(),
    sourceRootSha256: hash,
    mappingRootSha256: hash,
  })
  .strict();
export type MappingVerificationBinding = z.output<typeof mappingVerificationBinding>;
export const mappingVerificationIndexEntry = z.discriminatedUnion("kind", [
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
            .refine((value) => [...value].every((char) => char.charCodeAt(0) <= 255)),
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
          record: importMappingCatalogRecord,
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("rule-field"),
      value: z
        .object({ pageIndex: count, recordOffset: count.max(63), field, rule: importMappingRule })
        .strict(),
    })
    .strict(),
]);
export type MappingVerificationIndexEntry = z.output<typeof mappingVerificationIndexEntry>;
const frame = mappingVerificationBinding
  .extend({
    format: z.literal("senlo-import-mapping-index-v1"),
    entry: mappingVerificationIndexEntry,
  })
  .strict();
const padded = (n: number) => String(n).padStart(16, "0");
export function mappingVerificationIndexFields(
  binding: MappingVerificationBinding,
  entry: MappingVerificationIndexEntry,
) {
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
      key = archiveSha256(utf16Bytes(entry.value.label.ID));
      ordinal = entry.value.ordinal;
      break;
    case "label-used":
      key = archiveSha256(utf16Bytes(entry.value.labelId));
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
      if (rule.action[field] === undefined) throw new Error("Mapping rule index field is absent.");
      selectorSha256 = importMappingSelectorHash(
        { kind: "source-v2", rootSha256: binding.sourceRootSha256 },
        rule.selector,
      );
      ordinal = rule.ordinal;
      actionField = field;
      whenOrigin = rule.when.originFolder;
      whenFolder = rule.when.folder;
      key = [selectorSha256, field, whenOrigin ?? "any", whenFolder ?? "any", padded(ordinal)].join(
        "/",
      );
      break;
    }
  }
  if (key.length > 256) throw new Error("Mapping index key exceeds its bound.");
  const target =
    entry.kind === "rule-field" &&
    entry.value.field === "category" &&
    entry.value.rule.action.category?.kind === "set"
      ? entry.value.rule.action.category.target
      : null;
  return {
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
}
export function encodeMappingVerificationIndex(
  value: MappingVerificationBinding,
  input: MappingVerificationIndexEntry,
) {
  const binding = mappingVerificationBinding.parse(value),
    entry = mappingVerificationIndexEntry.parse(input),
    bytes = encodeArchiveMetadata(
      { format: "senlo-import-mapping-index-v1", ...binding, entry },
      IMPORT_MAPPING_LIMITS.pageBytes,
    );
  return {
    entry,
    bytes,
    sha256: archiveSha256(bytes),
    ...mappingVerificationIndexFields(binding, entry),
  };
}
export function decodeMappingVerificationIndex(
  bytes: Uint8Array,
  value: MappingVerificationBinding,
) {
  const decoded = frame.parse(decodeArchiveMetadata(bytes, IMPORT_MAPPING_LIMITS.pageBytes)),
    binding = mappingVerificationBinding.parse(value);
  for (const key of Object.keys(binding) as (keyof MappingVerificationBinding)[])
    if (decoded[key] !== binding[key]) throw new Error("Mapping index binding changed.");
  const canonical = encodeMappingVerificationIndex(binding, decoded.entry);
  if (
    canonical.bytes.length !== bytes.length ||
    !canonical.bytes.every((byte, i) => byte === bytes[i])
  )
    throw new Error("Mapping index bytes are not canonical.");
  return canonical;
}
