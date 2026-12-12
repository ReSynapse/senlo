/** Independent operator-local execution schemas and hashes. No app imports. */
import { createHash } from "node:crypto";
import { z } from "zod";
import { sourceFixtureMetadata } from "./source-fixture.ts";
import { offlineMappedSourcePublication } from "./source-publications.ts";
import {
  offlineMappingRuleSchema as importMappingRule,
  offlineMappingSourceSchema as importMappingSource,
  offlineMappingSelectorSchema as importMappingSelector,
  offlineMappingCategoryDefinitionSchema as importMappingCategoryDefinition,
  offlineMappingCategoryTargetSchema,
} from "./import-mapping.ts";
export {
  importMappingRule,
  importMappingSource,
  importMappingSelector,
  importMappingCategoryDefinition,
};
export type ImportMappingRule = z.output<typeof importMappingRule>;
export type ImportMappingSource = z.output<typeof importMappingSource>;
export type ImportMappingSelector = z.output<typeof importMappingSelector>;
export { OFFLINE_PROTON_JSON_LIMITS as SOURCE_JSON_LIMITS } from "./proton-json.ts";
export const archiveSha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
export class ArchiveSha256 {
  private readonly hash = createHash("sha256");
  update(bytes: Uint8Array) {
    this.hash.update(bytes);
  }
  digest() {
    return this.hash.digest("hex");
  }
  destroy() {
    this.hash.destroy();
  }
}
export const utf16Bytes = (value: string, start = 0, end = value.length * 2) =>
  new Uint8Array(Buffer.from(value, "utf16le").subarray(start, end));
export function categoryDefinitionHash(definition: {
  name: string;
  description: string;
  color: string;
}) {
  return createHash("sha256")
    .update(sourceFixtureMetadata({ domain: "senlo-import-mapping-category-definition-v1" }, 1024))
    .update(sourceFixtureMetadata(definition, 4096))
    .digest("hex");
}
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z.number().int().nonnegative().safe();
const { format: _format, ...publicationFields } = offlineMappedSourcePublication.shape;
export const sourceMappingExecutionBinding = z
  .object({
    ...publicationFields,
    organizationId: z.string().min(1).max(512),
    executionId: z.uuid(),
    sourceItemId: z.uuid(),
    sourceItemSha256: hash,
    kind: z.enum(["proton", "eml", "mbox"]),
    labelsSha256: hash.nullable(),
    metadata: z
      .object({ id: z.string().min(1).max(64), size: count.max(32 * 1024 * 1024), sha256: hash })
      .strict()
      .nullable(),
  })
  .strict()
  .refine((value) => value.predecessorPublicationId !== value.publicationId)
  .refine((value) =>
    value.kind === "proton"
      ? value.labelsSha256 !== null && value.metadata !== null
      : value.labelsSha256 === null && value.metadata === null,
  );
export type SourceMappingExecutionBinding = z.output<typeof sourceMappingExecutionBinding>;
export const mailSchema = z.object({
  folder: z.enum(["inbox", "sent", "drafts", "archive", "trash", "spam"]),
  originFolder: z.enum(["inbox", "sent", "drafts"]).default("inbox"),
  spamVerdict: z.enum(["unknown", "spam", "not_spam"]).default("unknown"),
  spamSource: z
    .enum(["none", "manual", "proton_import", "archive_import", "trusted_provider", "automatic"])
    .default("none"),
  spamRevision: z.number().int().min(0).default(0),
  spamClassifiedAt: z.iso.datetime().nullable().default(null),
  deliveryState: z.string(),
  categoryId: z.string().nullable(),
  confidence: z.number().nullable(),
  classificationModel: z.string().nullable(),
  unread: z.boolean(),
  starred: z.boolean(),
});
const winningOrdinals = z
  .object({
    folder: count.nullable(),
    category: count.nullable(),
    unread: count.nullable(),
    starred: count.nullable(),
  })
  .strict();
export const sourceMappingExecutionProjection = z
  .object({
    format: z.literal("senlo-source-mapping-projection-v1"),
    binding: sourceMappingExecutionBinding,
    originalSpam: z.boolean(),
    state: mailSchema,
    winners: z
      .object({
        folder: importMappingRule.optional(),
        category: importMappingRule.optional(),
        unread: importMappingRule.optional(),
        starred: importMappingRule.optional(),
      })
      .strict(),
    category: offlineMappingCategoryTargetSchema.nullable(),
    winningOrdinals,
  })
  .strict();
export type SourceMappingExecutionProjection = z.output<typeof sourceMappingExecutionProjection>;
const ref = (maximum: number) =>
  z.object({ size: count.positive().max(maximum), sha256: hash }).strict();
export const sourceMappedPublicationEntryMetadata = z
  .object({
    ...publicationFields,
    format: z.literal("senlo-source-message-v3"),
    logicalBytes: count.max(8 * 1024 ** 4),
    descriptor: ref(4 * 1024 * 1024),
    sourceItemId: z.uuid(),
    ordinal: count.max(999999),
    id: hash,
    fingerprint: hash,
    normalized: ref(8 * 1024 * 1024),
    attachmentCount: count.max(1000),
    sourceText: ref(32 * 1024 * 1024),
    executionId: z.uuid(),
    executionRevision: count.positive(),
    projectionSha256: hash,
  })
  .strict()
  .refine((value) => value.predecessorPublicationId !== value.publicationId);
