/** Mapped-source admission protocol. A receipt is not an instruction to
 * import messages or proof that a mapped publication is complete/reconciled. */
import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

function wellFormed(value: string) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}
const id = z.uuid(),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  mailboxId = z.string().min(1).max(64).refine(wellFormed);
export const sourceMappingPublicationBinding = z
  .object({
    publicationId: id,
    sourceJournalId: id,
    sourceRootSha256: hash,
    // Mailbox identifiers are existing opaque IDs, not necessarily UUIDs.
    mailboxId,
    mappingReviewId: id,
    mappingRootSha256: hash,
    verifiedIndexRevision: z.number().int().positive().safe(),
    predecessorPublicationId: id.nullable(),
  })
  .strict()
  .refine((value) => value.predecessorPublicationId !== value.publicationId, {
    message: "A publication cannot succeed itself.",
    path: ["predecessorPublicationId"],
  });
export type SourceMappingPublicationBinding = z.output<typeof sourceMappingPublicationBinding>;

export const sourceMappingPublicationReceipt = sourceMappingPublicationBinding
  .safeExtend({
    state: z.enum(["active", "finishing", "complete"]),
    current: z.boolean(),
    currentPublicationId: id,
  })
  .strip()
  .refine((value) => value.current === (value.currentPublicationId === value.publicationId), {
    message: "Publication currentness does not match the current head.",
    path: ["current"],
  });
export type SourceMappingPublicationReceipt = z.output<typeof sourceMappingPublicationReceipt>;

/** Read the actual owned legacy/mapped head before freezing a successor intent.
 * A null head is explicit absence, never a guessed predecessor. */
export const sourceMappingPublicationHead = z
  .object({
    sourceJournalId: id,
    sourceRootSha256: hash,
    mailboxId,
    currentPublicationId: id.nullable(),
  })
  .strip();
export type SourceMappingPublicationHead = z.output<typeof sourceMappingPublicationHead>;
export const readSourceMappingPublicationHead = defineEndpoint({
  method: "GET",
  path: "/api/mail-source-imports/:sourceJournalId/publication-head",
  params: z.object({ sourceJournalId: id }).strict(),
  query: z.object({}).strict(),
  response: z.object({ head: sourceMappingPublicationHead }),
});

export const readSourceMappingPublication = defineEndpoint({
  method: "GET",
  path: "/api/source-publications/:publicationId",
  params: z.object({ publicationId: id }).strict(),
  query: z.object({}).strict(),
  response: z.object({ publication: sourceMappingPublicationReceipt }),
});
export const admitSourceMappingPublication = defineEndpoint({
  method: "POST",
  path: "/api/source-publications",
  body: sourceMappingPublicationBinding,
  maxRequestBytes: 2048,
  response: z.object({ publication: sourceMappingPublicationReceipt }),
  status: 201,
});

/** Positive proof that this exact UUID can never be admitted. */
export const sourceMappingPublicationAbandonmentReceipt = z
  .object({
    outcome: z.literal("fenced"),
    binding: sourceMappingPublicationBinding,
  })
  .strict();
export type SourceMappingPublicationAbandonmentReceipt = z.output<
  typeof sourceMappingPublicationAbandonmentReceipt
>;
export const sourceMappingPublicationAbandonmentResult = z.discriminatedUnion("outcome", [
  sourceMappingPublicationAbandonmentReceipt,
  z
    .object({ outcome: z.literal("admitted"), publication: sourceMappingPublicationReceipt })
    .strict(),
]);
export type SourceMappingPublicationAbandonmentResult = z.output<
  typeof sourceMappingPublicationAbandonmentResult
>;
export const readSourceMappingPublicationAbandonment = defineEndpoint({
  method: "GET",
  path: "/api/source-publications/:publicationId/abandonment",
  params: z.object({ publicationId: id }).strict(),
  query: z.object({}).strict(),
  response: z.object({ abandonment: sourceMappingPublicationAbandonmentResult }),
});
export const abandonSourceMappingPublication = defineEndpoint({
  method: "POST",
  path: "/api/source-publications/:publicationId/abandonment",
  params: z.object({ publicationId: id }).strict(),
  body: sourceMappingPublicationBinding,
  response: z.object({ abandonment: sourceMappingPublicationAbandonmentResult }),
  maxRequestBytes: 2048,
  status: 200,
});
