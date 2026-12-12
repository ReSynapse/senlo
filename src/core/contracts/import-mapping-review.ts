/** Server retention receipts are declarations, never mapping/publication proof. */
import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { importMappingRoot, IMPORT_MAPPING_LIMITS } from "./import-mapping.ts";

const id = z.uuid(),
  count = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .refine((n) => !Object.is(n, -0)),
  stream = z.enum(["catalog", "rules"]),
  sourceParams = z.object({ id }),
  reviewParams = z.object({ reviewId: id }),
  pageParams = reviewParams.extend({ stream, index: z.coerce.number().pipe(count) }),
  pageBytes = z
    .string()
    .min(4)
    .max(4 * Math.ceil(IMPORT_MAPPING_LIMITS.pageBytes / 3))
    .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  progress = z
    .object({
      pages: count,
      records: count,
      bytes: count,
      chainSha256: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict();
export const importMappingReviewReceipt = z
  .object({
    id,
    sourceJournalId: id,
    root: importMappingRoot,
    rootSha256: z.string().regex(/^[a-f0-9]{64}$/),
    state: z.enum(["uploading", "declared", "retired"]),
    revision: count,
    catalog: progress,
    rules: progress,
    createdAt: z.iso.datetime(),
  })
  .strict();
export const createImportMappingReview = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/mapping-reviews",
  params: sourceParams,
  body: z.object({ id, root: importMappingRoot }).strict(),
  response: z.object({ review: importMappingReviewReceipt }),
  status: 201,
  maxRequestBytes: 32768,
});
export const readImportMappingReview = defineEndpoint({
  method: "GET",
  path: "/api/import-mapping-reviews/:reviewId",
  params: reviewParams,
  response: z.object({ review: importMappingReviewReceipt }),
});
export const putImportMappingPage = defineEndpoint({
  method: "PUT",
  path: "/api/import-mapping-reviews/:reviewId/pages/:stream/:index",
  params: pageParams,
  body: z.object({ bytes: pageBytes }).strict(),
  response: z.object({ review: importMappingReviewReceipt }),
  maxRequestBytes: 4 * Math.ceil(IMPORT_MAPPING_LIMITS.pageBytes / 3) + 64,
});
export const readImportMappingPage = defineEndpoint({
  method: "GET",
  path: "/api/import-mapping-reviews/:reviewId/pages/:stream/:index",
  params: pageParams,
  response: z.object({ bytes: pageBytes, sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
});
export const retireImportMappingReview = defineEndpoint({
  method: "POST",
  path: "/api/mail-source-imports/:id/mapping-reviews/:reviewId/retire",
  params: sourceParams.extend({ reviewId: id }),
  body: z.object({ root: importMappingRoot }).strict(),
  response: z.object({ review: importMappingReviewReceipt }),
  maxRequestBytes: 32768,
});
export type ImportMappingReviewReceipt = z.output<typeof importMappingReviewReceipt>;
