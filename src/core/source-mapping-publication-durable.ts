/** Exact durable publication recovery. Local receipts never grant server write
 * authority; explicit abandonment requires an exact positive server fence. */
import type { z } from "zod";
import { type ApiClient, type CallArgs } from "./api/client.ts";
import type { Endpoint } from "./api/endpoint.ts";
import type {
  SourceMappingPublicationAbandonmentResult,
  SourceMappingPublicationBinding,
} from "./contracts/source-mapping-publication.ts";
import {
  encodeSourceMappingPublicationIntent,
  decodeSourceMappingPublicationIntent,
  inspectSourceMappingPublication,
  admitSourceMappingPublicationIntent,
  SourceMappingPublicationIntentError,
  type SourceMappingPublicationIntentOptions,
} from "./source-mapping-publication-intent.ts";
import {
  checkSourceMappingPublicationStorageKey,
  checkSourceMappingPublicationStoredAbandonment,
  checkSourceMappingPublicationStoredReference,
  type SourceMappingPublicationStorage,
} from "./source-mapping-publication-storage.ts";

import { abandonSourceMappingPublicationIntent } from "./source-mapping-publication-abandonment.ts";

export interface DurableSourceMappingPublication {
  readonly reference: string;
  readonly binding: Readonly<SourceMappingPublicationBinding>;
  readonly admitted: boolean;
}
export interface DurableSourceMappingPublicationInput {
  scope: string;
  sourceJournalId: string;
  reference: string;
}
function conflict(): never {
  throw new SourceMappingPublicationIntentError("conflict");
}
function invalid(): never {
  throw new SourceMappingPublicationIntentError("invalid");
}
function authority(options: SourceMappingPublicationIntentOptions) {
  const signal = options.signal,
    isCurrent = options.isCurrent;
  let stopped = false;
  function current() {
    if (stopped || signal?.aborted) stopped = true;
    if (!stopped && isCurrent) {
      try {
        stopped = isCurrent() === false;
      } catch {
        stopped = true;
      }
    }
    if (stopped)
      throw Object.assign(new Error("Source publication context changed or stopped."), {
        name: "AbortError",
      });
  }
  async function observe<T>(work: Promise<T>): Promise<T> {
    try {
      const result = await work;
      current();
      return result;
    } catch (error) {
      current();
      throw error;
    }
  }
  current();
  return {
    current,
    observe,
    signal,
    options: {
      signal,
      isCurrent: () => {
        current();
        return true;
      },
    },
  };
}
type Authority = ReturnType<typeof authority>;
function captureStorage(storage: SourceMappingPublicationStorage) {
  return {
    readReference: storage.readReference.bind(storage),
    readHistory: storage.readHistory.bind(storage),
    compareExchangeReference: storage.compareExchangeReference.bind(storage),
    recordAdmission: storage.recordAdmission.bind(storage),
    retireAbandonedReference: storage.retireAbandonedReference.bind(storage),
  };
}
type Storage = ReturnType<typeof captureStorage>;
async function read(
  storage: Storage,
  scope: string,
  sourceId: string,
  saved: Authority,
): Promise<DurableSourceMappingPublication | null> {
  saved.current();
  const reference = await saved.observe(storage.readReference(scope, sourceId));
  if (reference === null) return null;
  const binding = checkSourceMappingPublicationStoredReference(scope, sourceId, reference),
    history = await saved.observe(storage.readHistory(scope, binding.publicationId));
  if (!history || history.reference !== reference) conflict();
  const admitted = history.admitted;
  if (typeof admitted !== "boolean" || typeof history.abandoned !== "boolean") invalid();
  if (history.abandoned) conflict();
  checkSourceMappingPublicationStoredReference(scope, sourceId, history.reference);
  if ((await saved.observe(storage.readReference(scope, sourceId))) !== reference) conflict();
  return Object.freeze({ reference, binding, admitted });
}
function capturedInput(input: DurableSourceMappingPublicationInput) {
  const scope = input.scope,
    sourceJournalId = input.sourceJournalId,
    reference = input.reference;
  checkSourceMappingPublicationStoredReference(scope, sourceJournalId, reference);
  return Object.freeze({ scope, sourceJournalId, reference });
}
async function exact(
  storage: Storage,
  input: Readonly<DurableSourceMappingPublicationInput>,
  saved: Authority,
  previous?: DurableSourceMappingPublication,
) {
  const value = await read(storage, input.scope, input.sourceJournalId, saved);
  if (!value || value.reference !== input.reference || (previous?.admitted && !value.admitted))
    conflict();
  return value;
}
export async function readDurableSourceMappingPublication(
  storage: SourceMappingPublicationStorage,
  scope: string,
  sourceId: string,
  options: SourceMappingPublicationIntentOptions = {},
) {
  const saved = authority(options),
    port = captureStorage(storage);
  checkSourceMappingPublicationStorageKey(scope, sourceId);
  return read(port, scope, sourceId, saved);
}
export async function saveDurableSourceMappingPublication(
  storage: SourceMappingPublicationStorage,
  scope: string,
  binding: SourceMappingPublicationBinding,
  expectedReference: string | null,
  options: SourceMappingPublicationIntentOptions = {},
) {
  const saved = authority(options),
    port = captureStorage(storage),
    reference = encodeSourceMappingPublicationIntent(scope, binding),
    frozen = capturedInput({
      scope,
      sourceJournalId: decodeSourceMappingPublicationIntent(reference, scope).sourceJournalId,
      reference,
    }),
    expected = expectedReference;
  if (expected !== null)
    checkSourceMappingPublicationStoredReference(scope, frozen.sourceJournalId, expected);
  const before = await read(port, scope, frozen.sourceJournalId, saved);
  if (
    (before?.reference ?? null) !== expected ||
    (before && before.reference !== reference && !before.admitted)
  )
    conflict();
  if (
    !(await saved.observe(
      port.compareExchangeReference(scope, frozen.sourceJournalId, expected, reference),
    ))
  )
    conflict();
  return exact(port, frozen, saved, before?.reference === reference ? before : undefined);
}
/** Every request rechecks the immutable local pointer before and after HTTP,
 * including a missing GET. A peer cannot turn that missing read into a late POST.
 * Errors retain their original identity unless context/pointer itself changed. */
function guardedApi(
  api: ApiClient,
  storage: Storage,
  input: Readonly<DurableSourceMappingPublicationInput>,
  saved: Authority,
  initial: DurableSourceMappingPublication,
): ApiClient {
  const call = api.call.bind(api);
  let latest = initial;
  return {
    async call<E extends Endpoint>(
      endpoint: E,
      ...args: CallArgs<E>
    ): Promise<z.output<E["response"]>> {
      latest = await exact(storage, input, saved, latest);
      let result: z.output<E["response"]>;
      try {
        result = await saved.observe(call(endpoint, ...args));
      } catch (error) {
        saved.current();
        latest = await exact(storage, input, saved, latest);
        throw error;
      }
      latest = await exact(storage, input, saved, latest);
      return result;
    },
  };
}
export async function inspectDurableSourceMappingPublication(
  api: ApiClient,
  storage: SourceMappingPublicationStorage,
  input: DurableSourceMappingPublicationInput,
  options: SourceMappingPublicationIntentOptions = {},
) {
  const saved = authority(options),
    port = captureStorage(storage),
    frozen = capturedInput(input),
    initial = await exact(port, frozen, saved);
  return inspectSourceMappingPublication(
    guardedApi(api, port, frozen, saved, initial),
    { scope: frozen.scope, reference: frozen.reference },
    saved.options,
  );
}
export async function admitDurableSourceMappingPublication(
  api: ApiClient,
  storage: SourceMappingPublicationStorage,
  input: DurableSourceMappingPublicationInput,
  options: SourceMappingPublicationIntentOptions = {},
) {
  const saved = authority(options),
    port = captureStorage(storage),
    frozen = capturedInput(input),
    initial = await exact(port, frozen, saved),
    receipt = await admitSourceMappingPublicationIntent(
      guardedApi(api, port, frozen, saved, initial),
      { scope: frozen.scope, reference: frozen.reference },
      saved.options,
    ),
    before = await exact(port, frozen, saved, initial);
  if (!(await saved.observe(port.recordAdmission(frozen.scope, frozen.reference, receipt))))
    conflict();
  const recorded = await exact(port, frozen, saved, before);
  if (!recorded.admitted) conflict();
  return receipt;
}

/** Denial-only proof: an exact immutable abandoned history plus a null pointer.
 * Read the pointer twice so a peer's successor cannot be adopted as our result. */
async function retired(
  storage: Storage,
  input: Readonly<DurableSourceMappingPublicationInput>,
  saved: Authority,
) {
  if ((await saved.observe(storage.readReference(input.scope, input.sourceJournalId))) !== null)
    conflict();
  const binding = decodeSourceMappingPublicationIntent(input.reference, input.scope),
    history = await saved.observe(storage.readHistory(input.scope, binding.publicationId));
  if (!history || history.reference !== input.reference) conflict();
  if (typeof history.admitted !== "boolean" || typeof history.abandoned !== "boolean") invalid();
  if (history.admitted || !history.abandoned) conflict();
  checkSourceMappingPublicationStoredReference(
    input.scope,
    input.sourceJournalId,
    history.reference,
  );
  if ((await saved.observe(storage.readReference(input.scope, input.sourceJournalId))) !== null)
    conflict();
  return Object.freeze({ outcome: "fenced" as const, binding });
}
/** Explicitly resolve the exact pending UUID. A winning admission remains local
 * and historical; only a winning server fence can atomically retire its pointer.
 * Unknown replies stop, and no path allocates another UUID or retries a mutation. */
export async function abandonDurableSourceMappingPublication(
  api: ApiClient,
  storage: SourceMappingPublicationStorage,
  input: DurableSourceMappingPublicationInput,
  options: SourceMappingPublicationIntentOptions = {},
): Promise<SourceMappingPublicationAbandonmentResult> {
  const saved = authority(options),
    port = captureStorage(storage),
    frozen = capturedInput(input),
    initial = await read(port, frozen.scope, frozen.sourceJournalId, saved);
  if (!initial) return retired(port, frozen, saved);
  if (initial.reference !== frozen.reference) conflict();
  const result = await abandonSourceMappingPublicationIntent(
    guardedApi(api, port, frozen, saved, initial),
    { scope: frozen.scope, reference: frozen.reference },
    saved.options,
  );
  const before = await exact(port, frozen, saved, initial);
  if (result.outcome === "admitted") {
    if (
      !(await saved.observe(
        port.recordAdmission(frozen.scope, frozen.reference, result.publication),
      ))
    )
      conflict();
    if (!(await exact(port, frozen, saved, before)).admitted) conflict();
    return result;
  }
  checkSourceMappingPublicationStoredAbandonment(frozen.scope, frozen.reference, result);
  if (before.admitted) conflict();
  if (
    !(await saved.observe(
      port.retireAbandonedReference(frozen.scope, frozen.sourceJournalId, frozen.reference, result),
    ))
  )
    conflict();
  await retired(port, frozen, saved);
  saved.current();
  return result;
}
