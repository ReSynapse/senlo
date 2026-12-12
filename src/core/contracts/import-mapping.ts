/** Declared import choices. These contracts confer no source or publication authority. */
import { z } from "zod";
import { sourceFolderSchema } from "./mail.ts";
import { SOURCE_FOLDER_GROUPS } from "../source-folder-mapping.ts";

export const IMPORT_MAPPING_LIMITS = Object.freeze({
  pageBytes: 1024 * 1024,
  pageRecords: 64,
  rootBytes: 16 * 1024,
  logicalBytes: 8 * 1024 ** 4,
  witnessCodeUnits: 65536,
});
export const IMPORT_MAPPING_ZERO_HASH = "0".repeat(64);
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

export const importMappingSource = z
  .object({ kind: z.enum(["source-v2", "portable-v1", "portable-v2"]), rootSha256: hash })
  .strict();
const sourceFolder = z
    .object({
      kind: z.literal("source-folder-group"),
      originFolder: origin,
      folder: sourceFolderSchema,
    })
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
      folder: sourceFolderSchema,
    })
    .strict();
export const importMappingSelector = z.discriminatedUnion("kind", [
  sourceFolder,
  protonLabel,
  container,
  portableCategory,
  portableFolder,
]);
export const importMappingCategoryDefinition = z
  .object({
    name: z.string().min(1).max(40),
    description: z.string().max(500),
    color: z.enum(["sage", "blue", "amber", "rose", "violet"]),
  })
  .strict();
export const importMappingCategoryTarget = importMappingCategoryDefinition
  .extend({ id: z.string().min(1).max(64), definitionSha256: hash })
  .strict();
const preserve = z.object({ kind: z.literal("preserve") }).strict();
export const importMappingRule = z
  .object({
    ordinal: count,
    selector: importMappingSelector,
    when: z
      .object({ originFolder: origin.nullable(), folder: sourceFolderSchema.nullable() })
      .strict(),
    action: z
      .object({
        folder: z
          .discriminatedUnion("kind", [
            preserve,
            z.object({ kind: z.literal("set"), value: sourceFolderSchema }).strict(),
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
export const importMappingCatalogRecord = z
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
export const importMappingPage = z.discriminatedUnion("stream", [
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
export const importMappingStreamSummary = z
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
export const importMappingRoot = z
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
export type ImportMappingSource = z.output<typeof importMappingSource>;
export type ImportMappingSelector = z.output<typeof importMappingSelector>;
export type ImportMappingCategoryTarget = z.output<typeof importMappingCategoryTarget>;
export type ImportMappingRule = z.output<typeof importMappingRule>;
export type ImportMappingCatalogRecord = z.output<typeof importMappingCatalogRecord>;
export type ImportMappingPage = z.output<typeof importMappingPage>;
export type ImportMappingRoot = z.output<typeof importMappingRoot>;
export type ImportMappingStreamSummary = z.output<typeof importMappingStreamSummary>;
