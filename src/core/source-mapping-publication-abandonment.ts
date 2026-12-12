/** Explicit exact-ID fencing only. Absence and unknown replies never permit
 * discarding an intent, allocating another UUID or changing server history. */
import { ApiError, type ApiClient } from "./api/client.ts";
import * as c from "./contracts/source-mapping-publication.ts";
import {
  decodeSourceMappingPublicationIntent,
  SourceMappingPublicationIntentError,
  type SourceMappingPublicationIntentInput,
  type SourceMappingPublicationIntentOptions,
} from "./source-mapping-publication-intent.ts";
function capture(
  input: SourceMappingPublicationIntentInput,
  options: SourceMappingPublicationIntentOptions,
) {
  const scope = input.scope,
    reference = input.reference,
    signal = options.signal,
    predicate = options.isCurrent,
    binding = decodeSourceMappingPublicationIntent(reference, scope);
  let stopped = false;
  function current() {
    if (signal?.aborted) stopped = true;
    if (!stopped && predicate) {
      try {
        stopped = predicate() === false;
      } catch {
        stopped = true;
      }
    }
    if (stopped)
      throw Object.assign(new Error("Source publication abandonment changed or stopped."), {
        name: "AbortError",
      });
  }
  function checked(value: unknown): c.SourceMappingPublicationAbandonmentResult {
    current();
    const parsed = c.sourceMappingPublicationAbandonmentResult.safeParse(value);
    if (!parsed.success) throw new SourceMappingPublicationIntentError("invalid");
    const result = parsed.data,
      actual = result.outcome === "fenced" ? result.binding : result.publication;
    for (const key of Object.keys(binding) as (keyof c.SourceMappingPublicationBinding)[])
      if (actual[key] !== binding[key]) throw new SourceMappingPublicationIntentError("conflict");
    Object.freeze(actual);
    return Object.freeze(result);
  }
  current();
  return {
    binding,
    signal,
    current,
    checked,
    isCurrent: () => {
      current();
      return true;
    },
  };
}
type Captured = ReturnType<typeof capture>;
async function inspect(api: ApiClient, saved: Captured) {
  saved.current();
  try {
    const result = await api.call(c.readSourceMappingPublicationAbandonment, {
      params: { publicationId: saved.binding.publicationId },
      signal: saved.signal,
      isCurrent: saved.isCurrent,
    });
    saved.current();
    return saved.checked(result.abandonment);
  } catch (error) {
    saved.current();
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}
/** Read-only receipt lookup. A missing receipt never causes a POST. */
export async function inspectSourceMappingPublicationAbandonment(
  api: ApiClient,
  input: SourceMappingPublicationIntentInput,
  options: SourceMappingPublicationIntentOptions = {},
) {
  const saved = capture(input, options),
    result = await inspect(api, saved);
  saved.current();
  return result;
}
/** Explicit fence: GET the same UUID first, then at most one full-binding POST
 * after owned absence. A matching admitted result is preserved, never retired. */
export async function abandonSourceMappingPublicationIntent(
  api: ApiClient,
  input: SourceMappingPublicationIntentInput,
  options: SourceMappingPublicationIntentOptions = {},
) {
  const saved = capture(input, options),
    existing = await inspect(api, saved);
  saved.current();
  if (existing) return existing;
  try {
    const result = await api.call(c.abandonSourceMappingPublication, {
      params: { publicationId: saved.binding.publicationId },
      body: { ...saved.binding },
      signal: saved.signal,
      isCurrent: saved.isCurrent,
    });
    saved.current();
    return saved.checked(result.abandonment);
  } catch (error) {
    saved.current();
    throw error;
  }
}
