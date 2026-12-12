/** Raw-source evidence has its own journal. Counts here are declarations, not
 * proof of message publication or a fabricated portable ZIP manifest. */
import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { PORTABLE_V2_LIMITS, archiveV2Hash } from "./mail-archive-v2.ts";
import { importObjectChunk } from "./mail-import-v2.ts";
import { archiveSourcePath } from "../archive-selection.ts";
import { sourceFolderMapping } from "../source-folder-mapping.ts";
import { sourceItemProgress } from "./mail-source-items.ts";
export const SOURCE_IMPORT_LIMITS = Object.freeze({
  files: 4_000_000,
  chunksPerPart: 32,
  verificationChunks: 4,
  page: 5,
});
/** Small-file transport only; source/chunk/inventory limits remain unchanged. */
export const SOURCE_FILE_BATCH_LIMITS = Object.freeze({
  files: 5,
  fileBytes: 64 * 1024,
  metadataBytes: 704 * 1024 - 4,
  requestBytes: 1024 * 1024,
});
const count = z.number().int().nonnegative().safe(),
  id = z.uuid();
export const sourceImportRoot = z
  .object({
    format: z.literal("senlo-source-plan-v2"),
    source: z.enum(["proton", "eml", "mbox"]),
    totalCount: count.positive().max(PORTABLE_V2_LIMITS.messages),
    readyCount: count.max(PORTABLE_V2_LIMITS.messages),
    rejectedCount: count.max(PORTABLE_V2_LIMITS.messages),
    unrecognizedCount: count.max(SOURCE_IMPORT_LIMITS.files),
    sourceFileCount: count.positive().max(SOURCE_IMPORT_LIMITS.files),
    sourceBytes: count.max(PORTABLE_V2_LIMITS.logicalBytes),
    sourceFilesSha256: archiveV2Hash,
    inventorySha256: archiveV2Hash,
    mboxDialect: z.enum(["mboxrd", "mboxo"]).nullable(),
    labels: z
      .object({
        pathSha256: archiveV2Hash,
        size: count.max(32 * 1024 * 1024),
        sha256: archiveV2Hash,
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.readyCount + value.rejectedCount !== value.totalCount ||
      value.unrecognizedCount > value.sourceFileCount ||
      (value.source === "mbox") !== (value.mboxDialect !== null) ||
      (value.source === "proton") !== (value.labels !== null)
    )
      context.addIssue({ code: "custom", message: "Source plan accounting is inconsistent." });
  });
export const sourceImportInput = z
  .object({
    id,
    mailboxId: z.string().min(1).max(64),
    name: z.string().trim().min(1).max(200),
    format: z.literal("senlo-source-import-v2"),
    root: sourceImportRoot,
    folderMapping: sourceFolderMapping.optional(),
  })
  .strict();
export const sourceImportJob = sourceImportInput
  .extend({
    state: z.enum(["staging", "source_verified"]),
    verifiedFiles: count.max(SOURCE_IMPORT_LIMITS.files),
    verifiedBytes: count.max(PORTABLE_V2_LIMITS.logicalBytes),
    createdAt: z.iso.datetime(),
    items: sourceItemProgress,
  })
  .strict()
  .superRefine((value, context) => {
    if (
      ((value.items.state === "verified" || value.items.verifiedCount > 0) &&
        value.state !== "source_verified") ||
      value.items.verifiedCount > value.root.totalCount ||
      value.items.readyCount > value.root.readyCount ||
      value.items.rejectedCount > value.root.rejectedCount ||
      (value.items.state === "verified" &&
        (value.items.verifiedCount !== value.root.totalCount ||
          value.items.readyCount !== value.root.readyCount ||
          value.items.rejectedCount !== value.root.rejectedCount)) ||
      value.verifiedFiles > value.root.sourceFileCount ||
      value.verifiedBytes > value.root.sourceBytes ||
      (value.state === "source_verified" &&
        (value.verifiedFiles !== value.root.sourceFileCount ||
          value.verifiedBytes !== value.root.sourceBytes))
    )
      context.addIssue({ code: "custom", message: "Source proof progress is inconsistent." });
  });
const sourcePath = z
  .string()
  .min(1)
  .max(65536)
  .refine((value) => {
    try {
      return archiveSourcePath(value) === value;
    } catch {
      return false;
    }
  }, "Use an unchanged canonical relative source path.");
export const sourceFileInput = z
  .object({
    ordinal: count.max(SOURCE_IMPORT_LIMITS.files - 1),
    path: sourcePath,
    size: count.max(PORTABLE_V2_LIMITS.logicalBytes),
    sha256: archiveV2Hash,
    lastModified: z.number().int().safe(),
  })
  .strict();
const sourceFileFields = sourceFileInput
  .extend({
    id,
    chunks: count,
    state: z.enum(["uploading", "verifying", "verified", "failed"]),
    verifiedChunks: count,
    reason: z.literal("hash_mismatch").nullable(),
  })
  .strict();
function fileProgress(
  value: {
    size: number;
    chunks: number;
    verifiedChunks: number;
    state: string;
    reason: string | null;
  },
  context: z.RefinementCtx,
) {
  if (
    value.chunks !== Math.ceil(value.size / PORTABLE_V2_LIMITS.chunkBytes) ||
    value.verifiedChunks > value.chunks ||
    ((value.state === "verified" || value.state === "failed") &&
      value.verifiedChunks !== value.chunks) ||
    (value.state === "failed" ? value.reason !== "hash_mismatch" : value.reason !== null)
  )
    context.addIssue({ code: "custom", message: "Source file progress is inconsistent." });
}
export const sourceFileReceipt = sourceFileFields.superRefine(fileProgress);
const filePreview = sourceFileFields
  .omit({ path: true })
  .extend({ filename: z.string().max(500), pathShortened: z.boolean() })
  .strict()
  .superRefine(fileProgress);
export const sourcePartInput = z
  .object({
    index: count,
    chunks: z.array(importObjectChunk).min(1).max(SOURCE_IMPORT_LIMITS.chunksPerPart),
  })
  .strict();
export const sourcePartReceipt = sourcePartInput
  .extend({ id, receivedChunks: z.array(count.max(31)).max(32) })
  .strict()
  .superRefine((value, context) => {
    if (
      new Set(value.receivedChunks).size !== value.receivedChunks.length ||
      value.receivedChunks.some((index) => index >= value.chunks.length)
    )
      context.addIssue({ code: "custom", message: "Source chunk receipts are inconsistent." });
  });
const jobParams = z.object({ id }),
  fileParams = jobParams.extend({ fileId: id }),
  partParams = fileParams.extend({ part: z.coerce.number().int().min(0) }),
  chunkParams = partParams.extend({ chunk: z.coerce.number().int().min(0).max(31) });
export const createSourceImport = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports",
  body: sourceImportInput,
  maxRequestBytes: 16384,
  response: z.object({ job: sourceImportJob }),
});
export const readSourceImport = defineEndpoint({
  method: "GET",
  path: "/api/mail-source-imports/:id",
  params: jobParams,
  response: z.object({ job: sourceImportJob }),
});
export const listSourceImports = defineEndpoint({
  method: "GET",
  path: "/api/mail-source-imports",
  query: z.object({ cursor: id.optional() }),
  response: z.object({ jobs: z.array(sourceImportJob).max(5), nextCursor: id.nullable() }),
});
export const registerSourceFile = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/files",
  params: jobParams,
  body: sourceFileInput,
  maxRequestBytes: 1024 * 1024,
  response: z.object({ file: sourceFileReceipt }),
});
export const batchSourceFiles = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/files/batch",
  params: jobParams,
  body: z.instanceof(Uint8Array),
  requestEncoding: "bytes",
  maxRequestBytes: SOURCE_FILE_BATCH_LIMITS.requestBytes,
  response: z.object({
    files: z.array(sourceFileReceipt.nullable()).min(1).max(SOURCE_FILE_BATCH_LIMITS.files),
  }),
});
export const listSourceFiles = defineEndpoint({
  method: "GET",
  path: "/api/mail-source-imports/:id/files",
  params: jobParams,
  query: z.object({ after: z.coerce.number().int().min(0).optional() }),
  response: z.object({
    files: z.array(filePreview).max(SOURCE_IMPORT_LIMITS.page),
    nextOrdinal: count.nullable(),
  }),
});
export const describeSourceFile = defineEndpoint({
  method: "GET",
  path: "/api/mail-source-imports/:id/files/:fileId",
  params: fileParams,
  response: z.object({ file: sourceFileReceipt }),
});
export const reserveSourcePart = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/files/:fileId/parts",
  params: fileParams,
  body: sourcePartInput,
  maxRequestBytes: 16384,
  response: z.object({ part: sourcePartReceipt }),
});
export const uploadSourceChunk = defineEndpoint({
  method: "PUT",
  path: "/api/mail-source-imports/:id/files/:fileId/parts/:part/chunks/:chunk",
  params: chunkParams,
  body: z.instanceof(Uint8Array),
  requestEncoding: "bytes",
  maxRequestBytes: PORTABLE_V2_LIMITS.chunkBytes,
  response: z.object({ part: sourcePartReceipt }),
});
export const downloadSourceChunk = defineEndpoint({
  method: "GET",
  path: "/api/mail-source-imports/:id/files/:fileId/parts/:part/chunks/:chunk",
  params: chunkParams,
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
export const verifySourceFile = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/files/:fileId/verify",
  params: fileParams,
  response: z.object({ file: sourceFileReceipt }),
});
export const verifySourceImport = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/verify",
  params: jobParams,
  response: z.object({ job: sourceImportJob }),
});
export type SourceImportRoot = z.output<typeof sourceImportRoot>;
export type SourceImportInput = z.output<typeof sourceImportInput>;
export type SourceFileInput = z.output<typeof sourceFileInput>;
export type SourcePartInput = z.output<typeof sourcePartInput>;
