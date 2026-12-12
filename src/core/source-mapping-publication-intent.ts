/** Immutable local admission intent only. No source/profile mutation, message
 * identity salt, winner cursor, import, retirement or automatic retry capability. */
import { z } from "zod";
import { ApiError, type ApiClient } from "./api/client.ts";
import * as c from "./contracts/source-mapping-publication.ts";

export const SOURCE_MAPPING_PUBLICATION_INTENT_BYTES = 8192;
export interface SourceMappingPublicationIntentInput {
  /** Canonical durable user/workspace key: JSON.stringify([userId, organizationId]). */
  scope: string;
  /** Exact persisted bytes, never rebuilt from current form values on retry. */
  reference: string;
}
export interface SourceMappingPublicationIntentOptions {
  /** Abort on context replacement, including during asynchronous native credential lookup. */
  signal?: AbortSignal;
  /** Captured generation predicate, permanently false after context replacement. */
  isCurrent?(): boolean;
}
export class SourceMappingPublicationIntentError extends ApiError {
  constructor(readonly reason: "invalid" | "conflict") {
    super(
      409,
      "source_mapping_publication_" + reason,
      reason === "conflict"
        ? "This publication no longer matches the saved request. Keep its identity and recover that same request."
        : "The saved publication request is invalid. Restore its unchanged local reference.",
    );
    this.name = "SourceMappingPublicationIntentError";
  }
}
function invalid(reason: SourceMappingPublicationIntentError["reason"] = "invalid"): never {
  throw new SourceMappingPublicationIntentError(reason);
}
function abort(): never {
  throw Object.assign(new Error("Source mapping publication review changed or stopped."), {
    name: "AbortError",
  });
}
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
const ownerId = z.string().min(1).max(512).refine(wellFormed),
  scopeSchema = z.string().min(1).max(512),
  ownerSchema = z.tuple([ownerId, ownerId]),
  intentSchema = z
    .object({
      format: z.literal("senlo-source-mapping-publication-intent-v1"),
      scope: scopeSchema,
      binding: c.sourceMappingPublicationBinding,
    })
    .strict();
export function checkSourceMappingPublicationScope(scope: string) {
  try {
    const parsed = scopeSchema.parse(scope),
      owner = ownerSchema.parse(JSON.parse(parsed));
    if (JSON.stringify(owner) !== parsed) invalid();
    return parsed;
  } catch {
    return invalid();
  }
}
function bounded(value: string) {
  if (
    typeof value !== "string" ||
    value.length > SOURCE_MAPPING_PUBLICATION_INTENT_BYTES ||
    new TextEncoder().encode(value).length > SOURCE_MAPPING_PUBLICATION_INTENT_BYTES
  )
    invalid();
}
/** Callers must durably persist/read back this exact reference before admission.
 * Supplying the currently retained reference forbids changing even one binding
 * field or allocating a successor while that pending intent remains unresolved.
 * This codec itself does not claim an atomic platform persistence operation. */
export function encodeSourceMappingPublicationIntent(
  scope: string,
  binding: c.SourceMappingPublicationBinding,
  retainedReference: string | null = null,
) {
  checkSourceMappingPublicationScope(scope);
  let value: z.output<typeof intentSchema>;
  try {
    value = intentSchema.parse({
      format: "senlo-source-mapping-publication-intent-v1",
      scope,
      binding,
    });
  } catch {
    return invalid();
  }
  const encoded = JSON.stringify(value);
  bounded(encoded);
  if (retainedReference !== null) {
    decodeSourceMappingPublicationIntent(retainedReference, scope);
    if (retainedReference !== encoded) invalid("conflict");
  }
  return encoded;
}
/** Strict canonical local recovery. Contains only owner scope and immutable IDs,
 * hashes/revision; no approval, source records, paths, labels, bodies or tokens. */
export function decodeSourceMappingPublicationIntent(value: string, scope: string) {
  checkSourceMappingPublicationScope(scope);
  bounded(value);
  try {
    const parsed = intentSchema.parse(JSON.parse(value));
    if (parsed.scope !== scope) invalid("conflict");
    if (JSON.stringify(parsed) !== value) invalid();
    return Object.freeze(parsed.binding);
  } catch (error) {
    if (error instanceof SourceMappingPublicationIntentError) throw error;
    return invalid();
  }
}
function authority(options: SourceMappingPublicationIntentOptions) {
  const signal = options.signal,
    isCurrent = options.isCurrent;
  let stopped = false;
  function current() {
    if (stopped || signal?.aborted) {
      stopped = true;
      abort();
    }
    if (isCurrent) {
      let valid = false;
      try {
        valid = isCurrent() !== false;
      } catch {
        /* Unavailable authority is not current authority. */
      }
      if (!valid) {
        stopped = true;
        abort();
      }
    }
  }
  current();
  return {
    signal,
    current,
    isCurrent: () => {
      current();
      return true;
    },
  };
}
function capture(
  input: SourceMappingPublicationIntentInput,
  options: SourceMappingPublicationIntentOptions,
) {
  const scope = input.scope,
    reference = input.reference,
    { signal, current, isCurrent } = authority(options);
  const binding = decodeSourceMappingPublicationIntent(reference, scope);
  function checked(value: unknown) {
    current();
    const parsed = c.sourceMappingPublicationReceipt.safeParse(value);
    if (!parsed.success) invalid();
    for (const key of Object.keys(binding) as (keyof c.SourceMappingPublicationBinding)[])
      if (parsed.data[key] !== binding[key]) invalid("conflict");
    return Object.freeze(parsed.data);
  }
  return { binding, signal, current, isCurrent, checked };
}
type Captured = ReturnType<typeof capture>;
async function inspect(api: ApiClient, saved: Captured) {
  saved.current();
  try {
    const result = await api.call(c.readSourceMappingPublication, {
      params: { publicationId: saved.binding.publicationId },
      signal: saved.signal,
      isCurrent: saved.isCurrent,
    });
    saved.current();
    return saved.checked(result.publication);
  } catch (error) {
    saved.current();
    // Absence is a read result, never a fresh identity or automatic mutation.
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}
/** Read-only recovery, including after an uncertain POST. Historical receipts
 * remain readable after supersession; currentness is a response snapshot, never
 * permission to import or reactivate. Never writes local storage or dispatches
 * another request after a missing receipt. */
export async function inspectSourceMappingPublication(
  api: ApiClient,
  input: SourceMappingPublicationIntentInput,
  options: SourceMappingPublicationIntentOptions = {},
) {
  const saved = capture(input, options),
    receipt = await inspect(api, saved);
  saved.current();
  return receipt;
}
export type SourceMappingPublicationHeadInput = Pick<
  c.SourceMappingPublicationHead,
  "sourceJournalId" | "sourceRootSha256" | "mailboxId"
>;
const headInput = c.sourceMappingPublicationHead.omit({ currentPublicationId: true }).strict();
/** Read-only head discovery for the exact original source/mailbox. Does not
 * construct an intent or carry lasting permission to admit a successor. */
export async function inspectSourceMappingPublicationHead(
  api: ApiClient,
  input: SourceMappingPublicationHeadInput,
  options: SourceMappingPublicationIntentOptions = {},
) {
  const saved = authority(options),
    parsed = headInput.safeParse(input);
  if (!parsed.success) invalid();
  const expected = Object.freeze(parsed.data);
  try {
    const result = await api.call(c.readSourceMappingPublicationHead, {
      params: { sourceJournalId: expected.sourceJournalId },
      signal: saved.signal,
      isCurrent: saved.isCurrent,
    });
    saved.current();
    const head = c.sourceMappingPublicationHead.safeParse(result.head);
    if (!head.success) invalid();
    for (const key of Object.keys(expected) as (keyof SourceMappingPublicationHeadInput)[])
      if (head.data[key] !== expected[key]) invalid("conflict");
    return Object.freeze(head.data);
  } catch (error) {
    saved.current();
    throw error;
  }
}

/** Explicit admission: read the same ID first. Only a current owned404 permits
 * ONE POST of the frozen binding. Errors (including lost replies/rate/conflict)
 * pass through unchanged; a later explicit call begins with GET again.
 * Existing historical receipts are returned unchanged without reactivation.
 * Product controls and platform persistence remain separate integration. */
export async function admitSourceMappingPublicationIntent(
  api: ApiClient,
  input: SourceMappingPublicationIntentInput,
  options: SourceMappingPublicationIntentOptions = {},
) {
  const saved = capture(input, options),
    existing = await inspect(api, saved);
  saved.current();
  // A superseded admission is still this exact request's receipt. Never POST
  // merely because current=false or attempt to restore a historical head.
  if (existing) return existing;
  try {
    const result = await api.call(c.admitSourceMappingPublication, {
      body: { ...saved.binding },
      signal: saved.signal,
      isCurrent: saved.isCurrent,
    });
    saved.current();
    return saved.checked(result.publication);
  } catch (error) {
    saved.current();
    throw error;
  }
}
