import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { attachmentSchema } from "./attachments.ts";
import { categorySchema, mailboxSchema, mailSchema, sourceFolderSchema } from "./mail.ts";
import { parseRfcMessageIds } from "../mail-recipients.ts";

export const MAILBOX_EXPORT_FORMAT = "senlo-mailbox-v1" as const;
// Keep inventory reads inside the smallest hosted database query allowance.
export const EXPORT_PAGE_SIZE = 5;
const id = z.string().min(1).max(64);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const params = z.object({ id });
const expected = z.object({ fingerprint: hash });
const rfcId = z.string().refine((value) => {
  const ids = parseRfcMessageIds(value);
  return ids.length === 1 && ids[0] === value;
}, "Use a valid RFC Message-ID.");
const recipientText = z
  .string()
  .refine((value) => !/[\r\n]/.test(value), "Recipient headers cannot contain new lines.");
export const exportInventoryEntry = z.object({ id, fingerprint: hash });
export const exportAttachmentSchema = attachmentSchema.extend({ sha256: hash });
export const preservedOriginalSchema = z.object({
  source: z.string(),
  sourceKey: z.string(),
  metadata: z.string(),
  labels: z.array(z.string()),
  sha256: hash,
  size: z.number().int().min(0),
});
export const exportMessageSchema = z
  .object({
    fingerprint: hash,
    message: mailSchema.extend({
      // Saved archives keep the retired `archive` as written; import lands it
      // in the original folder, marked read (ADR 0250).
      folder: sourceFolderSchema,
      // v1 archives predating normalized headers remain valid and explicitly
      // unknown. Current metadata always survives independently of raw MIME.
      cc: recipientText.default(""),
      bcc: recipientText.default(""),
      envelopeTo: z.email().max(320).nullable().default(null),
      headerTo: z.array(z.email().max(320)).default([]),
      replyTo: z.array(z.email().max(320)).default([]),
      rfcMessageId: rfcId.nullable().default(null),
      inReplyTo: z.array(rfcId).default([]),
      references: z.array(rfcId).default([]),
      providerMessageId: z.string().max(998).nullable().default(null),
      headersKnown: z.boolean().default(false),
      messageId: z.string().nullable(),
      source: z.string(),
      hasOriginal: z.boolean(),
      contentTruncated: z.boolean(),
      attachmentRevision: z.number().int().min(0),
    }),
    category: categorySchema.nullable(),
    preservedOriginal: preservedOriginalSchema.nullable(),
    eml: z.object({
      kind: z.enum(["original", "reconstructed"]),
      sha256: hash,
      size: z.number().int().min(0),
    }),
    attachments: z.array(exportAttachmentSchema),
  })
  .superRefine((value, ctx) => {
    const saved = value.message;
    if (
      (saved.folder === "spam" &&
        (saved.originFolder !== "inbox" || saved.spamVerdict !== "spam")) ||
      (saved.spamVerdict === "spam" && !["spam", "trash"].includes(saved.folder)) ||
      (saved.spamVerdict !== "unknown" &&
        (saved.spamSource === "none" || saved.originFolder !== "inbox"))
    )
      ctx.addIssue({
        code: "custom",
        path: ["message", "spamVerdict"],
        message: "Spam classification contradicts the saved folder, source or incoming role.",
      });
    const original = value.preservedOriginal;
    if (value.eml.kind === "original") {
      if (!original || original.sha256 !== value.eml.sha256 || original.size !== value.eml.size)
        ctx.addIssue({
          code: "custom",
          path: ["preservedOriginal"],
          message: "Original MIME requires matching preserved source evidence.",
        });
    } else if (original !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["preservedOriginal"],
        message: "Reconstructed MIME cannot claim preserved original evidence.",
      });
    }
  });

/** Re-enumerate and compare the complete inventory before finalizing an archive.
 * Each descriptor and byte request also requires its reviewed fingerprint.
 * This is a verified live export, not an immutable database snapshot.
 */
export const listMailboxExport = defineEndpoint({
  method: "GET",
  path: "/api/mailboxes/:id/export",
  params,
  query: z.object({ cursor: id.optional() }),
  response: z.object({
    format: z.literal(MAILBOX_EXPORT_FORMAT),
    mailbox: mailboxSchema,
    totalCount: z.number().int().min(0),
    entries: z.array(exportInventoryEntry).max(EXPORT_PAGE_SIZE),
    nextCursor: id.nullable(),
  }),
});
export const describeExportMessage = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/export",
  params,
  query: expected,
  response: exportMessageSchema,
});
export const downloadExportMessage = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/export-content",
  params,
  query: expected,
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
export const downloadExportAttachment = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/export-attachments/:attachmentId",
  params: params.extend({ attachmentId: id }),
  query: expected,
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
export type ExportInventoryEntry = z.infer<typeof exportInventoryEntry>;
export type ExportMessage = z.infer<typeof exportMessageSchema>;

export const portableFileSchema = z.object({
  path: z.string().min(1),
  sha256: hash,
  size: z.number().int().min(0),
});
export const portableMessagePathsSchema = z.object({
  id,
  fingerprint: hash,
  emlPath: z.string(),
  metadataPath: z.string(),
  attachmentPaths: z.array(z.object({ id, path: z.string() })),
});
export const portableVolumeSchema = z.object({
  index: z.number().int().min(1),
  filename: z.string(),
  sha256: hash,
  size: z.number().int().min(0),
  files: z.array(portableFileSchema),
});
export const portableManifestSchema = z.object({
  format: z.literal(MAILBOX_EXPORT_FORMAT),
  exportId: z.uuid(),
  createdAt: z.iso.datetime(),
  mailbox: mailboxSchema,
  totalCount: z.number().int().min(0),
  complete: z.literal(true),
  inventory: z.array(exportInventoryEntry),
  volumes: z.array(portableVolumeSchema),
  messages: z.array(portableMessagePathsSchema),
});
export type PortableManifest = z.infer<typeof portableManifestSchema>;
