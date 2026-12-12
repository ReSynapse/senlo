/** Durable local recovery identities. No local state grants server authority. */
import { z } from "zod";
import {
  sourceMappingPublicationReceipt,
  sourceMappingPublicationAbandonmentReceipt,
  type SourceMappingPublicationAbandonmentReceipt,
  type SourceMappingPublicationReceipt,
} from "./contracts/source-mapping-publication.ts";
import {
  checkSourceMappingPublicationScope,
  decodeSourceMappingPublicationIntent,
  SourceMappingPublicationIntentError,
} from "./source-mapping-publication-intent.ts";
export interface SourceMappingPublicationHistory {
  reference: string;
  /** Monotonic evidence that an exact owned receipt was observed. Never currentness. */
  admitted: boolean;
  /** Monotonic exact server fence evidence. Mutually exclusive with admitted. */
  abandoned: boolean;
}
export interface SourceMappingPublicationStorage {
  readReference(scope: string, sourceJournalId: string): Promise<string | null>;
  readHistory(
    scope: string,
    publicationId: string,
  ): Promise<SourceMappingPublicationHistory | null>;
  /** One atomic transaction: expected source pointer CAS plus immutable UUID history.
   * Replacing a different current intent requires its admitted marker. Pending
   * intents cannot be cleared/replaced, even after a server 404. An abandoned
   * target UUID must never be reinstalled, including from a null pointer. Same UUID with
   * different bytes always conflicts, including across sources and old history.
   * All references must be canonical, exact owner/source-bound intent bytes. */
  compareExchangeReference(
    scope: string,
    sourceJournalId: string,
    expected: string | null,
    next: string,
  ): Promise<boolean>;
  /** Match existing immutable history/reference and all receipt binding fields,
   * then monotonically mark admitted. Never create missing history or move a
   * pointer. Historical/superseded receipts are valid evidence, not authority. */
  recordAdmission(
    scope: string,
    reference: string,
    receipt: SourceMappingPublicationReceipt,
  ): Promise<boolean>;
  /** One atomic transaction: validate the exact positive server fence, match the
   * current source pointer and immutable history, refuse admitted history, then
   * mark abandoned and remove only that exact pointer. Keep immutable history.
   * Idempotent only when the pointer is null and this history is already abandoned.
   * A different peer pointer must never be removed. Old runtimes must be fenced. */
  retireAbandonedReference(
    scope: string,
    sourceJournalId: string,
    expectedReference: string,
    receipt: SourceMappingPublicationAbandonmentReceipt,
  ): Promise<boolean>;
  /** Source-UUID order, at most 20 references plus a bounded lookahead. */
  pageReferences(
    scope: string,
    after: string | null,
    limit: 20,
  ): Promise<{ references: string[]; nextCursor: string | null }>;
}
const id = z.uuid();
export function checkSourceMappingPublicationStorageKey(scope: string, value: string) {
  checkSourceMappingPublicationScope(scope);
  try {
    return id.parse(value);
  } catch {
    throw new SourceMappingPublicationIntentError("invalid");
  }
}
export function checkSourceMappingPublicationStoredReference(
  scope: string,
  sourceJournalId: string,
  reference: string,
) {
  checkSourceMappingPublicationStorageKey(scope, sourceJournalId);
  const binding = decodeSourceMappingPublicationIntent(reference, scope);
  if (binding.sourceJournalId !== sourceJournalId)
    throw new SourceMappingPublicationIntentError("conflict");
  return binding;
}
export function checkSourceMappingPublicationStoredAdmission(
  scope: string,
  reference: string,
  value: SourceMappingPublicationReceipt,
) {
  const binding = decodeSourceMappingPublicationIntent(reference, scope),
    parsed = sourceMappingPublicationReceipt.safeParse(value);
  if (!parsed.success) throw new SourceMappingPublicationIntentError("invalid");
  for (const key of Object.keys(binding) as (keyof typeof binding)[])
    if (parsed.data[key] !== binding[key])
      throw new SourceMappingPublicationIntentError("conflict");
  return parsed.data;
}

export function checkSourceMappingPublicationStoredAbandonment(
  scope: string,
  reference: string,
  value: SourceMappingPublicationAbandonmentReceipt,
) {
  const binding = decodeSourceMappingPublicationIntent(reference, scope),
    parsed = sourceMappingPublicationAbandonmentReceipt.safeParse(value);
  if (!parsed.success) throw new SourceMappingPublicationIntentError("invalid");
  for (const key of Object.keys(binding) as (keyof typeof binding)[])
    if (parsed.data.binding[key] !== binding[key])
      throw new SourceMappingPublicationIntentError("conflict");
  return parsed.data;
}
