import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { PORTABLE_V2_LIMITS, archiveV2Hash } from "./mail-archive-v2.ts";
import { SOURCE_PLAN_LIMITS, sourcePlanIssue } from "../mail-source-record.ts";
import { sourceFolderSchema } from "./mail.ts";
const count = z.number().int().nonnegative().safe();
export const sourceItemProgress = z
  .object({
    state: z.enum(["staging", "verifying", "verified"]),
    verifiedCount: count.max(PORTABLE_V2_LIMITS.messages),
    readyCount: count.max(PORTABLE_V2_LIMITS.messages),
    rejectedCount: count.max(PORTABLE_V2_LIMITS.messages),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      (value.state === "staging" && value.verifiedCount !== 0) ||
      value.readyCount + value.rejectedCount !== value.verifiedCount
    )
      ctx.addIssue({ code: "custom", message: "Source item accounting is inconsistent." });
  });
export const sourceItemInput = z
  .object({
    ordinal: count.max(PORTABLE_V2_LIMITS.messages - 1),
    sourceKey: archiveV2Hash,
    size: count.positive().max(SOURCE_PLAN_LIMITS.recordBytes),
    sha256: archiveV2Hash,
    chunks: z
      .array(
        z
          .object({
            size: count.positive().max(PORTABLE_V2_LIMITS.chunkBytes),
            sha256: archiveV2Hash,
          })
          .strict(),
      )
      .min(1)
      .max(8),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.chunks.length !== Math.ceil(value.size / PORTABLE_V2_LIMITS.chunkBytes) ||
      value.chunks.some(
        (chunk, index) =>
          chunk.size !==
          Math.min(
            PORTABLE_V2_LIMITS.chunkBytes,
            value.size - index * PORTABLE_V2_LIMITS.chunkBytes,
          ),
      )
    )
      ctx.addIssue({ code: "custom", message: "Source record chunks are inconsistent." });
  });
export const sourceItemPreview = z
  .object({
    filename: z.string().max(500),
    filenameShortened: z.boolean(),
    issue: sourcePlanIssue.nullable(),
    receivedAt: z.iso.datetime().nullable(),
    folder: sourceFolderSchema,
    unread: z.boolean(),
    starred: z.boolean(),
    labelCount: count,
  })
  .strict();
export const sourceItemReceipt = sourceItemInput
  .safeExtend({
    id: z.uuid(),
    state: z.enum(["staging", "verified"]),
    receivedChunks: z.array(count.max(7)).max(8),
    preview: sourceItemPreview.nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      new Set(value.receivedChunks).size !== value.receivedChunks.length ||
      value.receivedChunks.some((index) => index >= value.chunks.length) ||
      (value.state === "verified" &&
        (value.receivedChunks.length !== value.chunks.length || value.preview === null)) ||
      (value.state === "staging" && value.preview !== null)
    )
      ctx.addIssue({ code: "custom", message: "Source record receipts are inconsistent." });
  });
const jobParams = z.object({ id: z.uuid() }),
  itemParams = jobParams.extend({ itemId: z.uuid() }),
  chunkParams = itemParams.extend({ chunk: z.coerce.number().int().min(0).max(7) });
export const registerSourceItem = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/items",
  params: jobParams,
  body: sourceItemInput,
  maxRequestBytes: 16384,
  response: z.object({ item: sourceItemReceipt }),
});
export const describeSourceItem = defineEndpoint({
  method: "GET",
  path: "/api/mail-source-imports/:id/items/:itemId",
  params: itemParams,
  response: z.object({ item: sourceItemReceipt }),
});
export const listSourceItems = defineEndpoint({
  method: "GET",
  path: "/api/mail-source-imports/:id/items",
  params: jobParams,
  query: z.object({ after: z.coerce.number().int().min(0).optional() }),
  response: z.object({ items: z.array(sourceItemReceipt).max(5), nextOrdinal: count.nullable() }),
});
export const uploadSourceItemChunk = defineEndpoint({
  method: "PUT",
  path: "/api/mail-source-imports/:id/items/:itemId/chunks/:chunk",
  params: chunkParams,
  body: z.instanceof(Uint8Array),
  requestEncoding: "bytes",
  maxRequestBytes: PORTABLE_V2_LIMITS.chunkBytes,
  response: z.object({ item: sourceItemReceipt }),
});
export const downloadSourceItemChunk = defineEndpoint({
  method: "GET",
  path: "/api/mail-source-imports/:id/items/:itemId/chunks/:chunk",
  params: chunkParams,
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
export const verifySourceItem = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/items/:itemId/verify",
  params: itemParams,
  response: z.object({ item: sourceItemReceipt }),
});
export const verifySourceItems = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/items/verify",
  params: jobParams,
  response: z.object({ items: sourceItemProgress }),
});
export type SourceItemInput = z.output<typeof sourceItemInput>;
