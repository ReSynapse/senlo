import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { encodeArchiveJson } from "../archive-json.ts";
import { importJobSchema, importEntrySchema } from "./mail-transfer.ts";
import {
  archiveV2Root,
  archiveV2Id,
  archiveV2Hash,
  archiveV2Role,
  archiveV2ObjectBound,
  archiveV2RoleHasId,
  PORTABLE_V2_LIMITS,
} from "./mail-archive-v2.ts";
const count = z.number().int().nonnegative().safe();
export const portableV2JournalPreview = importJobSchema
  .pick({
    id: true,
    mailboxId: true,
    name: true,
    expectedCount: true,
    state: true,
    createdAt: true,
  })
  .extend({ expectedCount: count.max(PORTABLE_V2_LIMITS.messages) });
export const listPortableV2Imports = defineEndpoint({
  method: "GET",
  path: "/api/portable-mail-imports",
  query: z.object({ cursor: z.string().min(1).max(64).optional() }),
  response: z.object({
    jobs: z.array(portableV2JournalPreview).max(5),
    nextCursor: z.string().min(1).max(64).nullable(),
  }),
});
export const readPortableV2Import = defineEndpoint({
  method: "GET",
  path: "/api/portable-mail-imports/:id",
  params: z.object({ id: z.string().min(1).max(64) }),
  query: z.object({ cursor: z.string().min(1).max(64).optional() }),
  response: z.object({
    job: importJobSchema.extend({
      source: z.literal("portable"),
      expectedCount: count.max(PORTABLE_V2_LIMITS.messages),
      metadata: z.string().max(PORTABLE_V2_LIMITS.jobMetadataBytes),
    }),
    entries: z
      .array(
        importEntrySchema
          .pick({ id: true, filename: true, state: true, reason: true, mailId: true })
          .extend({ reason: z.string().max(2000).nullable() }),
      )
      .max(5),
    nextCursor: z.string().min(1).max(64).nullable(),
    counts: z.record(z.string(), count),
    reconciled: z.boolean(),
    finalization: z.object({ processed: count, total: count }),
  }),
});
export const portableV2JobMetadata = z
  .object({ format: z.literal("senlo-portable-import-v2"), root: archiveV2Root })
  .strict()
  .superRefine((value, context) => {
    try {
      encodeArchiveJson(value.root, PORTABLE_V2_LIMITS.rootBytes);
    } catch {
      context.addIssue({
        code: "custom",
        message: "The contained root exceeds the portable root bound.",
      });
    }
  });
export const portableV2EntryMetadata = z
  .object({
    format: z.literal("senlo-portable-message-v2"),
    ordinal: count.max(PORTABLE_V2_LIMITS.messages - 1),
    id: archiveV2Id,
    fingerprint: archiveV2Hash,
    logicalBytes: count.max(PORTABLE_V2_LIMITS.logicalBytes),
    descriptor: z
      .object({
        sha256: archiveV2Hash,
        size: count.positive().max(PORTABLE_V2_LIMITS.descriptorBytes),
      })
      .strict(),
  })
  .strict();
export const importObjectChunk = z
  .object({ size: count.positive().max(PORTABLE_V2_LIMITS.chunkBytes), sha256: archiveV2Hash })
  .strict();
export const importObjectRole = z.union([archiveV2Role, z.literal("source-normalized")]);
export type ImportObjectRole = z.output<typeof importObjectRole>;
export const importObjectBound = (role: ImportObjectRole) =>
  role === "source-normalized" ? 8 * 1024 * 1024 : archiveV2ObjectBound(role);
const objectShape = {
  role: importObjectRole,
  sourceId: archiveV2Id.nullable(),
  size: count.max(PORTABLE_V2_LIMITS.objectBytes),
  sha256: archiveV2Hash,
  chunks: z.array(importObjectChunk).max(32),
};
export const importObjectInput = z
  .object(objectShape)
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.size > importObjectBound(value.role) ||
      (value.role === "source-normalized" ? false : archiveV2RoleHasId(value.role)) !==
        (value.sourceId !== null) ||
      value.chunks.length !== Math.ceil(value.size / PORTABLE_V2_LIMITS.chunkBytes) ||
      value.chunks.some(
        (part, index) =>
          part.size !==
          Math.min(
            PORTABLE_V2_LIMITS.chunkBytes,
            value.size - index * PORTABLE_V2_LIMITS.chunkBytes,
          ),
      )
    )
      ctx.addIssue({
        code: "custom",
        message: "Object identity, size or chunks are inconsistent.",
      });
  });
export const importObjectSchema = z
  .object(objectShape)
  .omit({ chunks: true })
  .extend({
    id: z.uuid(),
    state: z.enum(["uploading", "sealing", "ready", "failed"]),
    receivedChunks: z.array(count.positive().max(32)).max(32),
  });
const entryParams = z.object({ id: archiveV2Id, entryId: archiveV2Id });
const objectParams = entryParams.extend({ objectId: z.uuid() });
export const reserveImportObject = defineEndpoint({
  method: "POST",
  path: "/api/mail-imports/:id/entries/:entryId/objects",
  params: entryParams,
  body: importObjectInput,
  maxRequestBytes: PORTABLE_V2_LIMITS.indexRecordBytes,
  response: z.object({ object: importObjectSchema }),
});
export const readImportObject = defineEndpoint({
  method: "GET",
  path: "/api/mail-imports/:id/entries/:entryId/objects/:objectId",
  params: objectParams,
  response: z.object({ object: importObjectSchema }),
});
export const uploadImportObjectChunk = defineEndpoint({
  method: "PUT",
  path: "/api/mail-imports/:id/entries/:entryId/objects/:objectId/chunks/:index",
  params: objectParams.extend({ index: z.coerce.number().int().min(1).max(32) }),
  body: z.instanceof(Uint8Array),
  requestEncoding: "bytes",
  maxRequestBytes: PORTABLE_V2_LIMITS.chunkBytes,
  response: z.object({ object: importObjectSchema }),
});
export const sealImportObject = defineEndpoint({
  method: "POST",
  path: "/api/mail-imports/:id/entries/:entryId/objects/:objectId/seal",
  params: objectParams,
  response: z.object({ object: importObjectSchema }),
});
export const publishImportSnapshot = defineEndpoint({
  method: "POST",
  path: "/api/mail-imports/:id/entries/:entryId/publish",
  params: entryParams,
  response: z.object({
    entryId: archiveV2Id,
    state: z.enum(["preparing", "imported", "duplicate"]),
    mailId: archiveV2Id.nullable(),
    preparedAttachments: count.max(PORTABLE_V2_LIMITS.attachments),
    totalAttachments: count.max(PORTABLE_V2_LIMITS.attachments),
  }),
});
export type ImportObjectInput = z.output<typeof importObjectInput>;
