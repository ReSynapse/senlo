import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { MAX_IMPORT_MESSAGE_BYTES } from "./mail-transfer.ts";

const id = z.string().min(1).max(64);
export const importFileReceiptSchema = z.object({
  sourceFileId: id,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().min(0).max(MAX_IMPORT_MESSAGE_BYTES),
});
export const uploadImportAttachment = defineEndpoint({
  method: "PUT",
  path: "/api/mail-imports/:id/entries/:entryId/attachments/:attachmentId/content",
  params: z.object({ id, entryId: id, attachmentId: id }),
  body: z.instanceof(Uint8Array),
  requestEncoding: "bytes",
  maxRequestBytes: MAX_IMPORT_MESSAGE_BYTES,
  response: z.object({ file: importFileReceiptSchema }),
});
