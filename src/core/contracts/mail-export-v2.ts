/** Private v2 export ports. Binary metadata avoids JSON escape expansion;
 * every content request is bounded and tied to the reviewed live fingerprint. */
import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import {
  archiveV2Descriptor,
  archiveV2Hash,
  archiveV2Id,
  archiveV2Mailbox,
  archiveV2Reference,
  PORTABLE_V2_LIMITS,
} from "./mail-archive-v2.ts";
const count = z.number().int().nonnegative().safe();
const params = z.object({ id: archiveV2Id });
const expected = z.object({ fingerprint: archiveV2Hash });
export const EXPORT_V2_PAGE_SIZE = 5;
export const EXPORT_V2_FILE_PAGE_BYTES = 96 * 1024;
export const exportV2Entry = z.object({
  id: archiveV2Id,
  readId: archiveV2Id,
  fingerprint: archiveV2Hash,
});
export const exportV2Snapshot = z.object({
  fingerprint: archiveV2Hash,
  message: archiveV2Descriptor.shape.message,
  category: archiveV2Descriptor.shape.category,
  historicalReply: archiveV2Descriptor.shape.historicalReply,
  attachments: count.max(PORTABLE_V2_LIMITS.attachments),
  // Null means reconstruct locally from the saved current fields/files.
  // Retained reconstructed MIME remains explicitly reconstructed.
  eml: archiveV2Descriptor.shape.eml.nullable(),
  sourceEvidence: archiveV2Reference.nullable(),
});
export const exportV2FilesPage = z.object({
  files: z
    .array(archiveV2Descriptor.shape.attachments.element.extend({ readId: archiveV2Id }))
    .max(EXPORT_V2_PAGE_SIZE),
  nextCursor: archiveV2Id.nullable(),
});
export const listMailboxExportV2 = defineEndpoint({
  method: "GET",
  path: "/api/mailboxes/:id/export-v2",
  params,
  query: z.object({ cursor: archiveV2Id.optional() }),
  response: z.object({
    mailbox: archiveV2Mailbox,
    // Count once at the beginning, never for every range/page request.
    totalCount: count.max(PORTABLE_V2_LIMITS.messages).nullable(),
    entries: z.array(exportV2Entry).max(EXPORT_V2_PAGE_SIZE),
    nextCursor: archiveV2Id.nullable(),
  }),
});
export const describeExportV2 = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/export-v2",
  params,
  query: expected,
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
export const listExportFilesV2 = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/export-v2/attachments",
  params,
  query: expected.extend({ cursor: archiveV2Id.optional() }),
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
const range = expected
  .extend({
    start: z.coerce.number().int().nonnegative().safe(),
    end: z.coerce.number().int().nonnegative().safe(),
  })
  .refine(
    (value) => value.end >= value.start && value.end - value.start <= PORTABLE_V2_LIMITS.chunkBytes,
    "Read at most one archive chunk.",
  );
export const readExportContentV2 = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/export-v2/content/:role",
  params: params.extend({ role: z.enum(["mime", "evidence", "source-metadata"]) }),
  query: range,
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
export const readExportFileV2 = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/export-v2/attachments/:attachmentId/content",
  params: params.extend({ attachmentId: archiveV2Id }),
  query: range,
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
