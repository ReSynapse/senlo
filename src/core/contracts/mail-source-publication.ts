import { z } from "zod";
import { sourceItemPreview } from "./mail-source-items.ts";
import { defineEndpoint } from "../api/endpoint.ts";
import { archiveV2Hash, PORTABLE_V2_LIMITS } from "./mail-archive-v2.ts";
const count = z.number().int().nonnegative().safe(),
  ref = (maximum: number) =>
    z.object({ size: count.positive().max(maximum), sha256: archiveV2Hash }).strict();
export const sourcePublicationJobMetadata = z
  .object({
    format: z.literal("senlo-source-publication-v2"),
    sourceJournalId: z.uuid(),
    rootSha256: archiveV2Hash,
    folderMappingSha256: archiveV2Hash.optional(),
  })
  .strict();
export const sourcePublicationEntryInput = z
  .object({
    logicalBytes: count.max(PORTABLE_V2_LIMITS.logicalBytes),
    descriptor: ref(PORTABLE_V2_LIMITS.descriptorBytes),
  })
  .strict();
export const sourcePublicationEntryMetadata = sourcePublicationEntryInput
  .extend({
    format: z.literal("senlo-source-message-v2"),
    sourceItemId: z.uuid(),
    ordinal: count.max(PORTABLE_V2_LIMITS.messages - 1),
    id: archiveV2Hash,
    fingerprint: archiveV2Hash,
    normalized: ref(8 * 1024 * 1024),
    attachmentCount: count.max(1000),
    sourceText: ref(32 * 1024 * 1024),
  })
  .strict();
export const sourcePublicationEntry = z
  .object({
    id: z.string().min(1).max(64),
    state: z.enum(["pending", "importing", "imported", "duplicate", "rejected", "failed"]),
    reason: z.string().max(200).nullable(),
    mailId: z.string().min(1).max(64).nullable(),
    snapshotVerified: z.boolean(),
    metadataVerified: z.boolean(),
  })
  .strict();
export const sourcePublicationReceipt = z
  .object({
    id: z.uuid(),
    mailboxId: z.string().min(1).max(64),
    state: z.enum(["active", "finishing", "complete"]),
    totalCount: count,
    readyCount: count,
    rejectedCount: count,
    processedSourceItems: count,
    importedCount: count,
    duplicateCount: count,
    failedCount: count,
    pendingCount: count,
    unavailableCount: count,
    reconciled: z.boolean(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.readyCount + value.rejectedCount !== value.totalCount ||
      value.importedCount + value.duplicateCount + value.failedCount + value.pendingCount !==
        value.readyCount ||
      value.processedSourceItems > value.totalCount ||
      value.unavailableCount > value.importedCount + value.duplicateCount ||
      (value.reconciled &&
        (value.state !== "complete" ||
          value.failedCount !== 0 ||
          value.pendingCount !== 0 ||
          value.unavailableCount !== 0 ||
          value.processedSourceItems !== value.totalCount))
    )
      ctx.addIssue({ code: "custom", message: "Source publication accounting is inconsistent." });
  });
const jobParams = z.object({ id: z.uuid() }),
  entryParams = jobParams.extend({ entryId: z.string().min(1).max(64) });
export const beginSourcePublication = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/publication",
  params: jobParams,
  response: z.object({ publication: sourcePublicationReceipt }),
});
export const registerSourcePublication = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/items/:itemId/publication",
  params: jobParams.extend({ itemId: z.uuid() }),
  body: sourcePublicationEntryInput,
  maxRequestBytes: 16384,
  response: z.object({ entry: sourcePublicationEntry }),
});
export const verifySourcePublicationMetadata = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/publication/:entryId/verify-metadata",
  params: entryParams,
  response: z.object({ entry: sourcePublicationEntry }),
});
export const verifySourcePublicationSnapshot = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/publication/:entryId/verify-snapshot",
  params: entryParams,
  response: z.object({ entry: sourcePublicationEntry }),
});
export const completeSourcePublication = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/publication/complete",
  params: jobParams,
  response: z.object({ publication: sourcePublicationReceipt }),
});
export const readSourcePublication = defineEndpoint({
  method: "GET",
  path: "/api/mail-source-imports/:id/publication",
  params: jobParams,
  query: z.object({ after: z.coerce.number().int().min(0).optional() }),
  response: z.object({
    publication: sourcePublicationReceipt,
    items: z
      .array(
        z
          .object({
            ordinal: count,
            sourceItemId: z.uuid(),
            preview: sourceItemPreview,
            issue: z
              .enum([
                "missing_content",
                "encrypted_source",
                "unsupported_format",
                "invalid_metadata",
                "too_large",
              ])
              .nullable(),
            entry: sourcePublicationEntry.nullable(),
          })
          .strict(),
      )
      .max(5),
    nextOrdinal: count.nullable(),
  }),
});
export type SourcePublicationEntryInput = z.output<typeof sourcePublicationEntryInput>;
