/** Explicit verification receipts reveal bounded progress, never private parser
 * state, raw source content or authority to import mail. */
import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
const hash = z.string().regex(/^[a-f0-9]{64}$/),
  count = z
    .number()
    .int()
    .nonnegative()
    .safe()
    .refine((n) => !Object.is(n, -0));
export const importMappingVerificationReceipt = z
  .object({
    id: z.uuid(),
    sourceJournalId: z.uuid(),
    rootSha256: hash,
    revision: count,
    state: z.enum(["pending", "verifying", "verified"]),
    phase: z.enum(["provider", "catalog", "rules", "finalize", "complete"]),
    sourceItems: count,
    catalogRecords: count,
    ruleRecords: count,
  })
  .strict();
export type ImportMappingVerificationReceipt = z.output<typeof importMappingVerificationReceipt>;
const params = z.object({ reviewId: z.uuid() });
export const readImportMappingVerification = defineEndpoint({
  method: "GET",
  path: "/api/import-mapping-reviews/:reviewId/verification",
  params,
  response: z.object({ verification: importMappingVerificationReceipt }),
});
export const stepImportMappingVerification = defineEndpoint({
  method: "POST",
  path: "/api/import-mapping-reviews/:reviewId/verification/step",
  params,
  body: z.object({ rootSha256: hash, expectedRevision: count }).strict(),
  response: z.object({ verification: importMappingVerificationReceipt }),
  maxRequestBytes: 256,
});
