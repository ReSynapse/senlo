/** Durable local save identity; not approval, source proof or a server receipt. */
import { z } from "zod";
import { decodeImportMappingRecovery, ImportMappingDraftError } from "./import-mapping-draft.ts";
export const IMPORT_MAPPING_PENDING_BYTES = 32 * 1024;
const pendingSchema = z
  .object({
    format: z.literal("senlo-import-mapping-pending-v1"),
    nextReference: z.string().max(8192),
    expectedReference: z.string().max(8192).nullable(),
  })
  .strict();
export type ImportMappingPending = z.output<typeof pendingSchema>;
export interface ImportMappingPendingStore {
  readPending(scope: string): Promise<string | null>;
  /** Exact CAS. A non-null pending identity may only replay identical bytes. */
  compareExchangePending(scope: string, expected: string | null, next: string): Promise<boolean>;
  /** Only finalize an exactly adopted, owned sealed next reference. */
  clearPending(scope: string, expected: string): Promise<boolean>;
  /** Exact pending CAS + unadopted identity tombstone/partial-page deletion.
   * Preserve the previous/peer reference. Refuse if next is already adopted. */
  abandonPending(scope: string, expected: string): Promise<boolean>;
}
export function encodeImportMappingPending(
  scope: string,
  input: Omit<ImportMappingPending, "format">,
) {
  const value = pendingSchema.parse({ format: "senlo-import-mapping-pending-v1", ...input });
  decodeImportMappingRecovery(value.nextReference, scope);
  if (value.expectedReference !== null) decodeImportMappingRecovery(value.expectedReference, scope);
  const encoded = JSON.stringify(value);
  if (new TextEncoder().encode(encoded).length > IMPORT_MAPPING_PENDING_BYTES)
    throw new ImportMappingDraftError("invalid");
  return encoded;
}
export function decodeImportMappingPending(value: string, scope: string): ImportMappingPending {
  if (
    typeof value !== "string" ||
    value.length > IMPORT_MAPPING_PENDING_BYTES ||
    new TextEncoder().encode(value).length > IMPORT_MAPPING_PENDING_BYTES
  )
    throw new ImportMappingDraftError("invalid");
  const parsed = pendingSchema.parse(JSON.parse(value));
  if (encodeImportMappingPending(scope, parsed) !== value)
    throw new ImportMappingDraftError("invalid");
  return parsed;
}
