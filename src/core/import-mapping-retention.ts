/** Explicit declaration retention over a fully verified durable local draft.
 * Opening/recovery is read-only. This never retires the only local choices and
 * has no publication capability; a server declaration is not mapping proof. */
import { z } from "zod";
import { ApiError, type ApiClient } from "./api/client.ts";
import * as c from "./contracts/import-mapping-review.ts";
import {
  hashImportMappingRoot,
  createImportMappingStreamSummary,
} from "./import-mapping-manifest.ts";
import { IMPORT_MAPPING_LIMITS } from "./contracts/import-mapping.ts";
import {
  decodeImportMappingRecovery,
  readImportMappingDraft,
  ImportMappingDraftError,
  type ImportMappingDraftOptions,
  type ImportMappingDraftStorage,
} from "./import-mapping-draft.ts";

export interface ImportMappingRetentionInput {
  scope: string;
  reference: string;
  sourceJournalId: string;
}
function capture(input: ImportMappingRetentionInput, options: ImportMappingDraftOptions) {
  const scope = input.scope,
    reference = input.reference,
    sourceJournalId = z.uuid().parse(input.sourceJournalId),
    decoded = decodeImportMappingRecovery(reference, scope),
    rootSha256 = hashImportMappingRoot(decoded.root);
  if (decoded.root.source.kind !== "source-v2") throw new ImportMappingDraftError("invalid");
  const frozenOptions = {
    signal: options.signal,
    isCurrent: options.isCurrent,
    createCatalogIndex: options.createCatalogIndex,
  };
  function current() {
    if (frozenOptions.signal?.aborted || frozenOptions.isCurrent?.() === false)
      throw new ImportMappingDraftError("aborted");
  }
  function checked(review: c.ImportMappingReviewReceipt) {
    current();
    if (
      review.id !== decoded.draftId ||
      review.sourceJournalId !== sourceJournalId ||
      review.rootSha256 !== rootSha256 ||
      hashImportMappingRoot(review.root) !== rootSha256 ||
      review.state === "retired"
    )
      throw new ImportMappingDraftError("conflict");
    for (const stream of ["catalog", "rules"] as const) {
      const received = review[stream],
        expected = decoded.root[stream];
      if (
        received.pages > expected.pages ||
        received.records > expected.records ||
        received.bytes > expected.bytes ||
        (received.pages === expected.pages &&
          (received.records !== expected.records ||
            received.bytes !== expected.bytes ||
            received.chainSha256 !== expected.chainSha256))
      )
        throw new ImportMappingDraftError("conflict");
    }
    return review;
  }
  return { scope, reference, sourceJournalId, decoded, options: frozenOptions, current, checked };
}
type Capture = ReturnType<typeof capture>;
async function retainedReference(storage: ImportMappingDraftStorage, frozen: Capture) {
  frozen.current();
  const actual = await storage.readReference(frozen.scope);
  frozen.current();
  if (actual !== frozen.reference) throw new ImportMappingDraftError("conflict");
}
async function inspect(api: ApiClient, storage: ImportMappingDraftStorage, frozen: Capture) {
  frozen.current();
  const draft = await readImportMappingDraft(storage, frozen.scope, frozen.options);
  frozen.current();
  if (!draft || draft.reference !== frozen.reference) throw new ImportMappingDraftError("conflict");
  let review: c.ImportMappingReviewReceipt | null;
  try {
    review = frozen.checked(
      (
        await api.call(c.readImportMappingReview, {
          params: { reviewId: frozen.decoded.draftId },
          signal: frozen.options.signal,
        })
      ).review,
    );
  } catch (error) {
    frozen.current();
    if (error instanceof ApiError && error.status === 404) review = null;
    else throw error;
  }
  await retainedReference(storage, frozen);
  return { draft, review };
}
/** Explicit read-only recovery after any lost server reply; missing is not a
 * request to allocate a new UUID or automatically retry a write. */
export async function inspectImportMappingRetention(
  api: ApiClient,
  storage: ImportMappingDraftStorage,
  input: ImportMappingRetentionInput,
  options: ImportMappingDraftOptions,
) {
  return inspect(api, storage, capture(input, options));
}
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64(bytes: Uint8Array) {
  let value = "";
  for (let offset = 0; offset < bytes.length; offset += 3) {
    const a = bytes[offset]!,
      b = bytes[offset + 1],
      c = bytes[offset + 2],
      packet = (a << 16) | ((b ?? 0) << 8) | (c ?? 0);
    value +=
      alphabet[(packet >>> 18) & 63]! +
      alphabet[(packet >>> 12) & 63]! +
      (b === undefined ? "=" : alphabet[(packet >>> 6) & 63]!) +
      (c === undefined ? "=" : alphabet[packet & 63]!);
  }
  return value;
}
/** Call only from an explicit reviewed action. Same-UUID retry inspects existing
 * receipts, reads exact committed pages and writes only the missing suffix.
 * It never runs from mount/relaunch/history and never creates an import job. */
export async function retainImportMappingDraft(
  api: ApiClient,
  storage: ImportMappingDraftStorage,
  input: ImportMappingRetentionInput,
  options: ImportMappingDraftOptions,
) {
  const frozen = capture(input, options),
    opened = await inspect(api, storage, frozen);
  let review = opened.review;
  if (!review) {
    await retainedReference(storage, frozen);
    review = frozen.checked(
      (
        await api.call(c.createImportMappingReview, {
          params: { id: frozen.sourceJournalId },
          body: { id: frozen.decoded.draftId, root: frozen.decoded.root },
          signal: frozen.options.signal,
        })
      ).review,
    );
    await retainedReference(storage, frozen);
  }
  for (const stream of ["catalog", "rules"] as const) {
    let index = 0;
    const summary = createImportMappingStreamSummary(stream);
    for await (const raw of storage.pages(frozen.scope, frozen.decoded.draftId, stream)) {
      await retainedReference(storage, frozen);
      if (
        !(raw instanceof Uint8Array) ||
        raw.length > IMPORT_MAPPING_LIMITS.pageBytes ||
        index >= frozen.decoded.root[stream].pages
      )
        throw new ImportMappingDraftError("invalid");
      const bytes = new Uint8Array(raw);
      summary.accept(bytes);
      const counted = summary.finish(),
        expected = frozen.decoded.root[stream];
      if (
        counted.pages > expected.pages ||
        counted.records > expected.records ||
        counted.bytes > expected.bytes ||
        (counted.pages === expected.pages && JSON.stringify(counted) !== JSON.stringify(expected))
      )
        throw new ImportMappingDraftError("invalid");
      const encoded = base64(bytes);
      if (index >= review[stream].pages) {
        review = frozen.checked(
          (
            await api.call(c.putImportMappingPage, {
              params: { reviewId: frozen.decoded.draftId, stream, index },
              body: { bytes: encoded },
              signal: frozen.options.signal,
            })
          ).review,
        );
        await retainedReference(storage, frozen);
      }
      const saved = await api.call(c.readImportMappingPage, {
        params: { reviewId: frozen.decoded.draftId, stream, index },
        signal: frozen.options.signal,
      });
      await retainedReference(storage, frozen);
      if (saved.bytes !== encoded) throw new ImportMappingDraftError("conflict");
      index++;
    }
    if (
      index !== frozen.decoded.root[stream].pages ||
      JSON.stringify(summary.finish()) !== JSON.stringify(frozen.decoded.root[stream])
    )
      throw new ImportMappingDraftError("missing");
  }
  const saved = frozen.checked(
    (
      await api.call(c.readImportMappingReview, {
        params: { reviewId: frozen.decoded.draftId },
        signal: frozen.options.signal,
      })
    ).review,
  );
  await retainedReference(storage, frozen);
  if (saved.state !== "declared") throw new ImportMappingDraftError("conflict");
  return saved;
}
