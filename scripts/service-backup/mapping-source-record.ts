/** Operator-local complete retained record schema mirror. It validates the
 * protocol shape; MIME/normalized content authority is not manufactured here. */
import { z } from "zod";
const ARCHIVE_CHUNK_BYTES = 1048576,
  MAX_IMPORT_MESSAGE_BYTES = 32 * 1048576,
  SOURCE_JSON_LIMITS = { codeUnits: 8 * 1048576 },
  PORTABLE_V2_LIMITS = { messages: 1000000 },
  folderSchema = z.enum(["inbox", "sent", "drafts", "archive", "trash", "spam"]),
  mboxCursorSchema = z
    .object({
      offset: z.number().int().nonnegative().safe(),
      mode: z.number().int().min(0).max(3),
      matched: z.number().int().min(0).max(4),
      many: z.boolean(),
      pending: z.array(z.number().int().min(0).max(255)).max(6),
    })
    .strict();
export const SOURCE_PLAN_LIMITS = Object.freeze({
  metadataBytes: 32 * 1024 * 1024,
  metadataCodeUnits: SOURCE_JSON_LIMITS.codeUnits,
  recordBytes: 8 * 1024 * 1024,
  previewBytes: 16 * 1024,
  labelDepth: 256,
});
const count = z.number().int().nonnegative().safe(),
  hashSchema = z.string().regex(/^[a-f0-9]{64}$/),
  pathSchema = z.string().max(65536),
  referenceSchema = z.object({ path: pathSchema, size: count, sha256: hashSchema }).strict(),
  sourceRecordChunk = z
    .object({ size: count.positive().max(ARCHIVE_CHUNK_BYTES), sha256: hashSchema })
    .strict(),
  sourcePlanFile = referenceSchema
    .extend({ chunks: count, lastModified: z.number().int().safe() })
    .superRefine((value, context) => {
      if (value.chunks !== Math.ceil(value.size / ARCHIVE_CHUNK_BYTES))
        context.addIssue({ code: "custom", message: "Source chunk accounting is inconsistent." });
    }),
  sourcePlanIssue = z.enum([
    "missing_content",
    "encrypted_source",
    "unsupported_format",
    "invalid_metadata",
    "too_large",
  ]),
  locatorSchema = z
    .object({
      path: pathSchema,
      start: count,
      end: count,
      dialect: z.enum(["mboxrd", "mboxo"]).nullable(),
    })
    .strict(),
  mimePartSchema = sourceRecordChunk.extend({ cursor: mboxCursorSchema.nullable() }),
  sourcePlanRecord = z
    .object({
      ordinal: count.max(PORTABLE_V2_LIMITS.messages - 1),
      sourceKey: hashSchema,
      filename: z.string().max(65600),
      issue: sourcePlanIssue.nullable(),
      notes: z.array(z.string().max(128 * 1024)).max(32),
      folder: folderSchema,
      originFolder: z.enum(["inbox", "sent", "drafts"]),
      receivedAt: z.iso.datetime().nullable(),
      unread: z.boolean(),
      starred: z.boolean(),
      labels: z.array(z.string().max(1000)).max(1000),
      labelCount: count,
      labelsIncomplete: z.boolean(),
      metadata: referenceSchema.nullable(),
      generatedMetadata: z.string().nullable(),
      source: locatorSchema.nullable(),
      rawSize: count,
      normalized: z
        .object({
          size: count.max(SOURCE_PLAN_LIMITS.recordBytes),
          sha256: hashSchema,
          attachmentCount: count.max(1000),
        })
        .strict()
        .nullable(),
      mime: z
        .object({
          size: count.max(MAX_IMPORT_MESSAGE_BYTES),
          sha256: hashSchema,
          chunks: z.array(mimePartSchema).max(32),
        })
        .superRefine((value, context) => {
          if (
            value.chunks.length !== Math.ceil(value.size / ARCHIVE_CHUNK_BYTES) ||
            value.chunks.some(
              (part, index) =>
                part.size !==
                Math.min(ARCHIVE_CHUNK_BYTES, value.size - index * ARCHIVE_CHUNK_BYTES),
            )
          )
            context.addIssue({ code: "custom", message: "MIME chunk accounting is inconsistent." });
        })
        .strict()
        .nullable(),
    })
    .strict();
export type SourcePlanRecord = z.output<typeof sourcePlanRecord>;

export { sourceRecordChunk, sourcePlanFile, sourcePlanIssue, sourcePlanRecord };
