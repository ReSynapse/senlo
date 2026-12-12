/** Portable archive v2 is separate from v1; v1 remains readable. A small final
 * root binds a contiguous chain of bounded volumes, never a mailbox-wide index. */
import { z } from "zod";
import { ARCHIVE_CHUNK_BYTES } from "../archive-hash.ts";
import {
  exportMessageSchema,
  exportAttachmentSchema,
  preservedOriginalSchema,
} from "./mail-export.ts";
export const PORTABLE_V2_LIMITS = Object.freeze({
  chunkBytes: ARCHIVE_CHUNK_BYTES,
  volumeBytes: 20 * 1024 * 1024,
  indexBytes: 1024 * 1024,
  indexRecordBytes: 16 * 1024,
  volumeRecords: 1000,
  zipFiles: 1000,
  zipDirectoryBytes: 256 * 1024,
  descriptorBytes: 4 * 1024 * 1024,
  evidenceBytes: 8 * 1024 * 1024,
  sourceMetadataBytes: 16 * 1024 * 1024,
  attachmentIndexBytes: 1024 * 1024,
  attachmentMetadataBytes: 16 * 1024,
  objectBytes: 32 * 1024 * 1024,
  attachments: 1000,
  rootBytes: 16 * 1024,
  // The job nests the same bounded root, adding a fixed format/root envelope.
  jobMetadataBytes: 16 * 1024 + 128,
  messages: 1_000_000,
  volumes: 1_000_000,
  logicalBytes: 8 * 1024 ** 4,
});
export const PORTABLE_V2_FORMAT = "senlo-mailbox-v2" as const;
export const PORTABLE_V2_INVENTORY_ALGORITHM = "sha256-chain-v1" as const;
export const PORTABLE_V2_METADATA_ENCODING = "typed-tree-v1" as const;
export const PORTABLE_V2_ZERO_HASH = "0".repeat(64);
function wellFormedId(value: string) {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
}
export const archiveV2Id = z.string().min(1).max(64).refine(wellFormedId);
export const archiveV2Hash = z.string().regex(/^[a-f0-9]{64}$/);
const count = z.number().int().nonnegative().safe();
export const archiveV2Mailbox = z
  .object({ id: archiveV2Id, address: z.email().max(320), name: z.string().max(200) })
  .strict();
export const archiveV2Reference = z
  .object({ sha256: archiveV2Hash, size: count.max(PORTABLE_V2_LIMITS.evidenceBytes) })
  .strict();
export const archiveV2Descriptor = z
  .object({
    fingerprint: archiveV2Hash,
    message: exportMessageSchema.shape.message
      .extend({
        id: archiveV2Id,
        mailboxId: archiveV2Id,
        replyToId: archiveV2Id.nullable(),
        text: z.string().max(100_000),
      })
      .strict(),
    category: exportMessageSchema.shape.category
      .unwrap()
      .extend({ id: archiveV2Id })
      .strict()
      .nullable(),
    sourceEvidence: archiveV2Reference.nullable(),
    historicalReply: z
      .object({ mailboxId: archiveV2Id, id: archiveV2Id })
      .strict()
      .nullable()
      .optional(),
    eml: exportMessageSchema.shape.eml
      .extend({ size: count.max(PORTABLE_V2_LIMITS.objectBytes) })
      .strict(),
    attachments: z
      .array(exportAttachmentSchema.extend({ id: archiveV2Id }).strict())
      .max(PORTABLE_V2_LIMITS.attachments),
  })
  .strict()
  .superRefine((value, context) => {
    // Reuse established normalized mail/Spam/MIME authority checks. Large source
    // evidence is a separate typed object, not nested into this descriptor.
    const checked = exportMessageSchema.safeParse({
      ...value,
      preservedOriginal: value.sourceEvidence
        ? {
            source: "archive-v2-check",
            sourceKey: "",
            metadata: "{}",
            labels: [],
            sha256: value.eml.sha256,
            size: value.eml.size,
          }
        : null,
    });
    if (!checked.success)
      context.addIssue({
        code: "custom",
        message: "Saved mail state or original provenance is inconsistent.",
      });
    if ((value.category?.id ?? null) !== value.message.categoryId)
      context.addIssue({ code: "custom", message: "Saved category identity is inconsistent." });
    if (new Set(value.attachments.map((file) => file.id)).size !== value.attachments.length)
      context.addIssue({ code: "custom", message: "Saved attachment identifiers are not unique." });
    if (value.historicalReply && value.message.replyToId !== null)
      context.addIssue({
        code: "custom",
        message: "A historical reply cannot be a current source link.",
      });
  });
export const archiveV2Evidence = preservedOriginalSchema
  .extend({
    source: z.string().min(1).max(64),
    sourceKey: z.string().max(1000),
    metadata: z.string().max(PORTABLE_V2_LIMITS.evidenceBytes),
    labels: z.array(z.string().max(1000)).max(1000),
    size: count.max(PORTABLE_V2_LIMITS.objectBytes),
  })
  .strict();
const reference = (maximum: number) =>
  z.object({ sha256: archiveV2Hash, size: count.max(maximum) }).strict();
export const archiveV2AttachmentMetadata = exportAttachmentSchema
  .extend({ id: archiveV2Id })
  .strict();
export const archiveV2AttachmentIndexEntry = z
  .object({
    id: archiveV2Id,
    size: count.max(PORTABLE_V2_LIMITS.objectBytes),
    sha256: archiveV2Hash,
    metadata: reference(PORTABLE_V2_LIMITS.attachmentMetadataBytes),
  })
  .strict();
export const archiveV2AttachmentIndex = z
  .array(archiveV2AttachmentIndexEntry)
  .max(PORTABLE_V2_LIMITS.attachments)
  .superRefine((files, context) => {
    if (new Set(files.map((file) => file.id)).size !== files.length)
      context.addIssue({ code: "custom", message: "Attachment identifiers must be unique." });
  });
export const archiveV2WireDescriptor = z
  .object({
    fingerprint: archiveV2Hash,
    message: archiveV2Descriptor.shape.message,
    category: archiveV2Descriptor.shape.category,
    sourceEvidence: reference(PORTABLE_V2_LIMITS.evidenceBytes).nullable(),
    historicalReply: archiveV2Descriptor.shape.historicalReply,
    eml: archiveV2Descriptor.shape.eml,
    attachmentIndex: reference(PORTABLE_V2_LIMITS.attachmentIndexBytes).extend({
      count: count.max(PORTABLE_V2_LIMITS.attachments),
    }),
  })
  .strict();
export const archiveV2WireEvidence = archiveV2Evidence
  .omit({ metadata: true })
  .extend({
    metadata: reference(PORTABLE_V2_LIMITS.sourceMetadataBytes).refine(
      (value) => value.size % 2 === 0,
    ),
  })
  .strict();
export const archiveV2Role = z.enum([
  "descriptor",
  "attachment-index",
  "evidence",
  "source-metadata",
  "mime",
  "attachment-metadata",
  "attachment",
]);
export function archiveV2RoleHasId(role: ArchiveV2Role) {
  return role === "attachment" || role === "attachment-metadata";
}
export const archiveV2Record = z
  .discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("message_start"),
        ordinal: count.max(PORTABLE_V2_LIMITS.messages - 1),
        id: archiveV2Id,
        fingerprint: archiveV2Hash,
      })
      .strict(),
    z
      .object({
        kind: z.literal("object_start"),
        role: archiveV2Role,
        id: archiveV2Id.nullable(),
        size: count.max(PORTABLE_V2_LIMITS.objectBytes),
        sha256: archiveV2Hash,
      })
      .strict(),
    z
      .object({
        kind: z.literal("chunk"),
        sequence: count.positive(),
        size: count.positive().max(PORTABLE_V2_LIMITS.chunkBytes),
        sha256: archiveV2Hash,
      })
      .strict(),
    z.object({ kind: z.literal("object_end") }).strict(),
    z.object({ kind: z.literal("message_end") }).strict(),
  ])
  .superRefine((record, context) => {
    if (record.kind !== "object_start") return;
    const bound = archiveV2ObjectBound(record.role);
    if (record.size > bound || archiveV2RoleHasId(record.role) !== (record.id !== null))
      context.addIssue({ code: "custom", message: "Object role, identity or size is invalid." });
  });
export const archiveV2Index = z
  .object({
    format: z.literal(PORTABLE_V2_FORMAT),
    exportId: z.uuid(),
    index: count.positive().max(PORTABLE_V2_LIMITS.volumes),
    previousSha256: archiveV2Hash,
    records: z.array(archiveV2Record).min(1).max(PORTABLE_V2_LIMITS.volumeRecords),
  })
  .strict();
export const archiveV2Root = z
  .object({
    format: z.literal(PORTABLE_V2_FORMAT),
    inventoryAlgorithm: z.literal(PORTABLE_V2_INVENTORY_ALGORITHM),
    metadataEncoding: z.literal(PORTABLE_V2_METADATA_ENCODING),
    exportId: z.uuid(),
    createdAt: z.iso.datetime(),
    mailbox: archiveV2Mailbox,
    complete: z.literal(true),
    totalCount: count.max(PORTABLE_V2_LIMITS.messages),
    logicalBytes: count.max(PORTABLE_V2_LIMITS.logicalBytes),
    volumeCount: count.max(PORTABLE_V2_LIMITS.volumes),
    lastVolumeSha256: archiveV2Hash,
    inventorySha256: archiveV2Hash,
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.volumeCount === 0) !== (value.lastVolumeSha256 === PORTABLE_V2_ZERO_HASH) ||
      (value.totalCount === 0 && (value.volumeCount !== 0 || value.logicalBytes !== 0)) ||
      (value.totalCount > 0 && value.volumeCount === 0)
    )
      context.addIssue({ code: "custom", message: "Final archive accounting is inconsistent." });
  });
export type ArchiveV2Descriptor = z.output<typeof archiveV2Descriptor>;
export type ArchiveV2Evidence = z.output<typeof archiveV2Evidence>;
export type ArchiveV2Record = z.output<typeof archiveV2Record>;
export type ArchiveV2Root = z.output<typeof archiveV2Root>;
export type ArchiveV2Role = z.output<typeof archiveV2Role>;
export type ArchiveV2WireDescriptor = z.output<typeof archiveV2WireDescriptor>;
export type ArchiveV2WireEvidence = z.output<typeof archiveV2WireEvidence>;
export type ArchiveV2AttachmentIndex = z.output<typeof archiveV2AttachmentIndex>;
export function archiveV2ObjectBound(role: ArchiveV2Role): number {
  switch (role) {
    case "descriptor":
      return PORTABLE_V2_LIMITS.descriptorBytes;
    case "attachment-index":
      return PORTABLE_V2_LIMITS.attachmentIndexBytes;
    case "attachment-metadata":
      return PORTABLE_V2_LIMITS.attachmentMetadataBytes;
    case "source-metadata":
      return PORTABLE_V2_LIMITS.sourceMetadataBytes;
    case "evidence":
      return PORTABLE_V2_LIMITS.evidenceBytes;
    default:
      return PORTABLE_V2_LIMITS.objectBytes;
  }
}
export function archiveV2VolumeFilename(exportId: string, index: number) {
  if (
    !z.uuid().safeParse(exportId).success ||
    !Number.isSafeInteger(index) ||
    index < 1 ||
    index > PORTABLE_V2_LIMITS.volumes
  )
    throw new Error("Invalid portable volume identity.");
  return `mailbox-${exportId}-${String(index).padStart(8, "0")}.zip`;
}
export function archiveV2ChunkPath(sequence: number) {
  if (!Number.isSafeInteger(sequence) || sequence < 1)
    throw new Error("Invalid portable chunk sequence.");
  return `chunks/${String(sequence).padStart(16, "0")}.bin`;
}
