/** Original-item preparation. Private engine state is never accepted from a client. */
import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { mailSchema, sourceFolderSchema } from "./mail.ts";
import { importMappingRule, importMappingCategoryTarget } from "./import-mapping.ts";
import { sourceMappingPublicationBinding } from "./source-mapping-publication.ts";
import {
  sourcePublicationEntryInput,
  sourcePublicationEntryMetadata,
  sourcePublicationEntry,
  sourcePublicationReceipt,
  readSourcePublication,
} from "./mail-source-publication.ts";
const id = z.uuid(),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z.number().int().nonnegative().safe();
export const sourceMappingExecutionBinding = sourceMappingPublicationBinding
  .safeExtend({
    organizationId: z.string().min(1).max(512),
    executionId: id,
    sourceItemId: id,
    sourceItemSha256: hash,
    kind: z.enum(["proton", "eml", "mbox"]),
    labelsSha256: hash.nullable(),
    metadata: z
      .object({ id: z.string().min(1).max(64), size: count.max(32 * 1024 * 1024), sha256: hash })
      .strict()
      .nullable(),
  })
  .refine(
    (value) =>
      value.kind === "proton"
        ? value.labelsSha256 !== null && value.metadata !== null
        : value.labelsSha256 === null && value.metadata === null,
    { message: "Original provider proof does not match the source kind." },
  );
export type SourceMappingExecutionBinding = z.output<typeof sourceMappingExecutionBinding>;
export const sourceMappingProjectionState = mailSchema
  .pick({
    folder: true,
    originFolder: true,
    spamVerdict: true,
    spamSource: true,
    spamRevision: true,
    spamClassifiedAt: true,
    deliveryState: true,
    categoryId: true,
    confidence: true,
    classificationModel: true,
    unread: true,
    starred: true,
  })
  // Import evidence keeps the retired `archive` as written (ADR 0250).
  .extend({ folder: sourceFolderSchema });
const winningOrdinals = z
  .object({
    folder: count.nullable(),
    category: count.nullable(),
    unread: count.nullable(),
    starred: count.nullable(),
  })
  .strict();
export const sourceMappingExecutionProjection = z
  .object({
    format: z.literal("senlo-source-mapping-projection-v1"),
    binding: sourceMappingExecutionBinding,
    originalSpam: z.boolean(),
    state: sourceMappingProjectionState,
    winners: z
      .object({
        folder: importMappingRule.optional(),
        category: importMappingRule.optional(),
        unread: importMappingRule.optional(),
        starred: importMappingRule.optional(),
      })
      .strict(),
    category: importMappingCategoryTarget.nullable(),
    winningOrdinals,
  })
  .strict();
export type SourceMappingExecutionProjection = z.output<typeof sourceMappingExecutionProjection>;
export const sourceMappingExecutionReceipt = z
  .object({
    id,
    publicationId: id,
    sourceItemId: id,
    sourceItemSha256: hash,
    revision: count,
    state: z.enum(["preparing", "prepared"]),
    phase: z.enum(["base", "metadata", "labels", "project", "done"]),
    projection: z
      .object({
        state: sourceMappingProjectionState,
        category: importMappingCategoryTarget.nullable(),
        winningOrdinals,
      })
      .strict()
      .nullable(),
    projectionSha256: hash.nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      (value.state === "prepared") !== (value.phase === "done") ||
      (value.state === "prepared") !==
        (value.projection !== null && value.projectionSha256 !== null) ||
      (value.state === "preparing" &&
        (value.projection !== null || value.projectionSha256 !== null))
    )
      ctx.addIssue({ code: "custom", message: "Preparation receipt is inconsistent." });
  });
export type SourceMappingExecutionReceipt = z.output<typeof sourceMappingExecutionReceipt>;
const params = z.object({ publicationId: id, sourceItemId: id }).strict();
export const readSourceMappingExecution = defineEndpoint({
  method: "GET",
  path: "/api/source-publications/:publicationId/items/:sourceItemId/preparation",
  params,
  query: z.object({}).strict(),
  response: z.object({ preparation: sourceMappingExecutionReceipt }),
});
export const sourceMappingExecutionStepInput = z
  .object({ sourceItemSha256: hash, expectedRevision: count })
  .strict();
export type SourceMappingExecutionStepInput = z.output<typeof sourceMappingExecutionStepInput>;
export const stepSourceMappingExecution = defineEndpoint({
  method: "POST",
  path: "/api/source-publications/:publicationId/items/:sourceItemId/preparation/step",
  params,
  body: sourceMappingExecutionStepInput,
  maxRequestBytes: 256,
  response: z.object({ preparation: sourceMappingExecutionReceipt }),
});
/** Immutable descriptor registration refers to server-proved preparation. */
export const sourceMappedPublicationEntryInput = sourcePublicationEntryInput
  .extend({
    executionRevision: count.positive(),
    projectionSha256: hash,
  })
  .strict();
export const sourceMappedPublicationEntryMetadata = sourcePublicationEntryMetadata
  .omit({ format: true })
  .extend({
    ...sourceMappingPublicationBinding.shape,
    format: z.literal("senlo-source-message-v3"),
    executionId: id,
    executionRevision: count.positive(),
    projectionSha256: hash,
  })
  .strict();
export type SourceMappedPublicationEntryMetadata = z.output<
  typeof sourceMappedPublicationEntryMetadata
>;
export const registerMappedSourcePublication = defineEndpoint({
  method: "POST",
  path: "/api/source-publications/:publicationId/items/:sourceItemId/entry",
  params,
  body: sourceMappedPublicationEntryInput,
  maxRequestBytes: 16384,
  response: z.object({ entry: sourcePublicationEntry }),
});

const mappedEntryParams = z
  .object({ publicationId: id, entryId: z.string().min(1).max(64) })
  .strict();
export const verifyMappedSourcePublicationMetadata = defineEndpoint({
  method: "POST",
  path: "/api/source-publications/:publicationId/entries/:entryId/verify-metadata",
  params: mappedEntryParams,
  response: z.object({ entry: sourcePublicationEntry }),
});
export const verifyMappedSourcePublicationSnapshot = defineEndpoint({
  method: "POST",
  path: "/api/source-publications/:publicationId/entries/:entryId/verify-snapshot",
  params: mappedEntryParams,
  response: z.object({ entry: sourcePublicationEntry }),
});
export const completeMappedSourcePublication = defineEndpoint({
  method: "POST",
  path: "/api/source-publications/:publicationId/complete",
  params: z.object({ publicationId: id }).strict(),
  response: z.object({
    binding: sourceMappingPublicationBinding,
    publication: sourcePublicationReceipt,
  }),
});
export const readMappedSourcePublication = defineEndpoint({
  method: "GET",
  path: "/api/source-publications/:publicationId/report",
  params: z.object({ publicationId: id }).strict(),
  query: z.object({ after: z.coerce.number().int().min(0).optional() }).strict(),
  response: readSourcePublication.response.extend({ binding: sourceMappingPublicationBinding }),
});
