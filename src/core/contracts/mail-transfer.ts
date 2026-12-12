import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { sourceFolderSchema } from "./mail.ts";

export const MAX_IMPORT_MESSAGE_BYTES = 32 * 1024 * 1024;
export const MAX_IMPORT_METADATA_BYTES = 256 * 1024;
const id = z.string().min(1).max(64),
  hash = z.string().regex(/^[a-f0-9]{64}$/);
const params = z.object({ id });
const importFinalization = z.object({
  processed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});
export const importEntryInput = z.object({
  sourceKey: hash,
  filename: z.string().min(1).max(1000),
  sha256: hash,
  size: z.number().int().min(0),
  metadata: z.string().max(MAX_IMPORT_METADATA_BYTES).default("{}"),
  folder: sourceFolderSchema.default("inbox"),
  originFolder: z.enum(["inbox", "sent", "drafts"]).default("inbox"),
  receivedAt: z.iso.datetime(),
  unread: z.boolean().default(false),
  starred: z.boolean().default(false),
  labels: z.array(z.string().max(1000)).max(1000).default([]),
});
export const importEntrySchema = importEntryInput.extend({
  id,
  state: z.enum(["pending", "importing", "imported", "duplicate", "rejected", "failed"]),
  reason: z.string().nullable(),
  mailId: id.nullable(),
});
export const importJobInput = z.object({
  id: z.uuid(),
  mailboxId: id,
  name: z.string().trim().min(1).max(200),
  source: z.enum(["proton", "eml", "mbox", "portable"]),
  expectedCount: z.number().int().min(0),
  metadata: z.string().max(MAX_IMPORT_METADATA_BYTES).default("{}"),
});
export const importJobSchema = importJobInput.extend({
  state: z.enum(["active", "finishing", "complete"]),
  createdAt: z.iso.datetime(),
});
export const createMailImport = defineEndpoint({
  method: "POST",
  path: "/api/mail-imports",
  body: importJobInput,
  maxRequestBytes: 1024 * 1024,
  response: z.object({ job: importJobSchema }),
});
export const listMailImports = defineEndpoint({
  method: "GET",
  path: "/api/mail-imports",
  query: z.object({ cursor: id.optional() }),
  response: z.object({ jobs: z.array(importJobSchema), nextCursor: id.nullable() }),
});
export const registerImportEntries = defineEndpoint({
  method: "POST",
  path: "/api/mail-imports/:id/entries",
  params,
  body: z.object({ entries: z.array(importEntryInput).min(1).max(50) }),
  maxRequestBytes: 1024 * 1024,
  response: z.object({ entries: z.array(importEntrySchema) }),
});
export const readMailImport = defineEndpoint({
  method: "GET",
  path: "/api/mail-imports/:id",
  params,
  query: z.object({ cursor: id.optional() }),
  response: z.object({
    job: importJobSchema,
    entries: z.array(importEntrySchema),
    nextCursor: id.nullable(),
    counts: z.record(z.string(), z.number().int().min(0)),
    reconciled: z.boolean(),
    finalization: importFinalization.optional(),
  }),
});
export const uploadImportMessage = defineEndpoint({
  method: "PUT",
  path: "/api/mail-imports/:id/entries/:entryId/content",
  params: params.extend({ entryId: id }),
  body: z.instanceof(Uint8Array),
  requestEncoding: "bytes",
  maxRequestBytes: MAX_IMPORT_MESSAGE_BYTES,
  response: z.object({ entry: importEntrySchema }),
});
export const completeMailImport = defineEndpoint({
  method: "POST",
  path: "/api/mail-imports/:id/complete",
  params,
  response: z.object({
    job: importJobSchema,
    reconciled: z.boolean(),
    finalization: importFinalization.optional(),
  }),
});
export const rejectImportEntry = defineEndpoint({
  method: "POST",
  path: "/api/mail-imports/:id/entries/:entryId/reject",
  params: params.extend({ entryId: id }),
  body: z.object({
    reason: z.enum([
      "missing_content",
      "encrypted_source",
      "unsupported_format",
      "invalid_metadata",
      "too_large",
    ]),
  }),
  response: z.object({ entry: importEntrySchema }),
});
export const downloadOriginalMessage = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/original",
  params,
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
export const originalMessageMetadata = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/original-metadata",
  params,
  response: z.object({
    sha256: hash,
    size: z.number().int(),
    source: z.string(),
    mimeKind: z.enum(["original", "reconstructed"]),
    metadata: z.string(),
    labels: z.array(z.string()),
  }),
});
export type ImportEntryInput = z.input<typeof importEntryInput>;
export type ImportEntry = z.output<typeof importEntrySchema>;
