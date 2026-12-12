import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

// Cloudflare Email Routing and Email Sending limit the entire MIME message.
export const MAX_EMAIL_BYTES = 25 * 1024 * 1024;
// Only the structured send API has an attachment-count limit.
export const MAX_SEND_ATTACHMENTS = 32;
// Necessary bound on decoded data. Cloudflare checks the full MIME after encoding.
export const MAX_ATTACHMENT_BYTES = (MAX_EMAIL_BYTES / 4) * 3;
export const EMAIL_ATTACHMENT_LIMIT =
  "Email supports up to 32 attachments and 25 MiB for the complete message.";
export function attachmentPayloadBytes(size: number) {
  return 4 * Math.ceil(size / 3);
}
export const attachmentFilename = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    // oxlint-disable-next-line no-control-regex -- reject/sanitize untrusted MIME control characters.
    (value) => !/[\x00-\x1f\x7f/\\]/.test(value),
    "Use a filename without path separators or control characters.",
  );
export const attachmentType = z
  .string()
  .max(127)
  .regex(/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/);
export const attachmentSchema = z.object({
  id: z.string(),
  filename: attachmentFilename,
  type: attachmentType,
  size: z
    .number()
    .int()
    .min(0)
    .max(32 * 1024 * 1024),
  disposition: z.enum(["attachment", "inline"]),
  contentId: z.string().max(998).nullable(),
});
export type MailAttachment = z.infer<typeof attachmentSchema>;
const params = z.object({ id: z.string().min(1).max(64) });
const fileParams = params.extend({ attachmentId: z.string().min(1).max(64) });
export const attachmentUploadMetadata = z.object({
  filename: attachmentFilename,
  type: attachmentType,
  // Retrying the same file with the same ID returns its committed attachment.
  uploadId: z.uuid().optional(),
});
export const ATTACHMENT_METADATA_HEADER = "x-senlo-attachment";
const uploaded = z.object({ attachment: attachmentSchema });
export const listAttachments = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/attachments",
  params,
  // Reading imported history is independent of outbound provider limits.
  response: z.object({ attachments: z.array(attachmentSchema) }),
});
export const uploadAttachment = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/attachments",
  params,
  status: 201,
  maxRequestBytes: MAX_EMAIL_BYTES + 4096,
  // Older clients use JSON. The Worker checks canonical base64 when decoding.
  body: attachmentUploadMetadata.extend({ content: z.string().max(MAX_EMAIL_BYTES) }),
  response: uploaded,
});
export const uploadAttachmentContent = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/attachments/content",
  params,
  requestEncoding: "bytes",
  maxRequestBytes: MAX_ATTACHMENT_BYTES,
  body: z.custom<Uint8Array>((value) => value instanceof Uint8Array),
  status: 201,
  response: uploaded,
});
export const readAttachment = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/attachments/:attachmentId",
  params: fileParams,
  response: z.object({ attachment: attachmentSchema, content: z.string().max(45 * 1024 * 1024) }),
});
/** The attachment's exact bytes, streamed. Honours a single `Range` and sends
 * an `ETag`; older clients keep using the base64 `readAttachment`. */
export const downloadAttachmentContent = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/attachments/:attachmentId/content",
  params: fileParams,
  responseEncoding: "bytes",
  response: z.instanceof(Uint8Array),
});
export const removeAttachment = defineEndpoint({
  method: "DELETE",
  path: "/api/mail/:id/attachments/:attachmentId",
  params: fileParams,
  response: z.object({ removed: z.literal(true) }),
});
/** Forward: copies files of another owned message onto this idle draft on the
 * server. Retrying the same copy returns the files already made. */
export const copyAttachments = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/attachments/copy",
  params,
  status: 201,
  body: z.object({
    fromMailId: z.string().min(1).max(64),
    attachmentIds: z.array(z.string().min(1).max(64)).min(1).max(MAX_SEND_ATTACHMENTS),
  }),
  response: z.object({ attachments: z.array(attachmentSchema) }),
});
