/** Read-only exact publication-review recovery. Current/dirty/pending editor
 * choices are never read as a replacement, moved, retired or overwritten. */
import { ApiError, type ApiClient, type CallArgs } from "./api/client.ts";
import type { Endpoint, EndpointResponse } from "./api/endpoint.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata } from "./archive-metadata.ts";
import type { ArchiveStore, ArchiveStoreFactory } from "./archive-store.ts";
import {
  IMPORT_MAPPING_LIMITS,
  type ImportMappingRule,
  type ImportMappingCatalogRecord,
} from "./contracts/import-mapping.ts";
import {
  sourceMappingPublicationBinding,
  type SourceMappingPublicationBinding,
} from "./contracts/source-mapping-publication.ts";
import { readImportMappingReview } from "./contracts/import-mapping-review.ts";
import {
  type ImportMappingDraftStorage,
  type ImportMappingDraftOptions,
  readImportMappingDraftByIdentity,
  ImportMappingDraftError,
} from "./import-mapping-draft.ts";
import { createImportMappingCatalogIndex } from "./import-mapping-index.ts";
import {
  checkImportMappingRule,
  createImportMappingStreamSummary,
  hashImportMappingRoot,
  importMappingSelectorHash,
  verifyImportMappingManifest,
} from "./import-mapping-manifest.ts";
import { inspectImportMappingVerification } from "./import-mapping-verification.ts";

export interface FrozenSourceMappingRulePage {
  rows: { rule: ImportMappingRule; catalog: ImportMappingCatalogRecord }[];
  offset: number;
  nextOffset: number | null;
}
function unavailable(): never {
  throw new ApiError(
    409,
    "publication_review_unavailable",
    "The exact saved choices for this request are unavailable. Keep this publication request and restore its private mapping storage. Creating another review cannot resume this identity.",
  );
}
function conflict(): never {
  throw new ApiError(
    409,
    "publication_review_changed",
    "Saved choices or server verification do not match this request. Keep its identity and read the same publication before continuing.",
  );
}
function sameSummary(
  a: { pages: number; records: number; bytes: number; chainSha256: string },
  b: { pages: number; records: number; bytes: number; chainSha256: string },
) {
  return (
    a.pages === b.pages &&
    a.records === b.records &&
    a.bytes === b.bytes &&
    a.chainSha256 === b.chainSha256
  );
}
const ordinalKey = (ordinal: number) => String(ordinal).padStart(16, "0");
/** Local history is integrity evidence only. Exact declared server review and
 * terminal verification are required before exposing this as an approval input. */
export async function readSourceMappingFrozenReview(
  api: ApiClient,
  storage: ImportMappingDraftStorage,
  input: { scope: string; binding: SourceMappingPublicationBinding; sourceItems: number },
  options: ImportMappingDraftOptions & { createStore: ArchiveStoreFactory },
) {
  const scope = input.scope,
    binding = Object.freeze(sourceMappingPublicationBinding.parse(input.binding)),
    sourceItems = input.sourceItems,
    signal = options.signal;
  if (!Number.isSafeInteger(sourceItems) || sourceItems < 1) conflict();
  let closed = false,
    stopped = false,
    running: Promise<unknown> | null = null,
    closing: Promise<void> | null = null,
    store: ArchiveStore | null = null;
  function current() {
    if (!stopped) {
      try {
        stopped = closed || signal?.aborted === true || options.isCurrent?.() === false;
      } catch {
        stopped = true;
      }
    }
    if (stopped)
      throw Object.assign(new Error("Saved publication review stopped."), { name: "AbortError" });
  }
  const readApi: ApiClient = {
    call<E extends Endpoint>(endpoint: E, ...args: CallArgs<E>): Promise<EndpointResponse<E>> {
      current();
      const input = args[0],
        previous = input?.isCurrent;
      return api.call(
        endpoint,
        ...([
          {
            ...input,
            isCurrent: () => {
              current();
              return previous?.() !== false;
            },
          },
        ] as CallArgs<E>),
      );
    },
  };
  async function dispose() {
    if (closing) return closing;
    closed = true;
    signal?.removeEventListener("abort", aborted);
    closing = (async () => {
      await running?.catch(() => {});
      await store?.dispose();
    })();
    return closing;
  }
  function aborted() {
    void dispose().catch(() => {});
  }
  current();
  let draft: Awaited<ReturnType<typeof readImportMappingDraftByIdentity>>;
  try {
    draft = await readImportMappingDraftByIdentity(
      storage,
      {
        scope,
        draftId: binding.mappingReviewId,
        rootSha256: binding.mappingRootSha256,
        source: { kind: "source-v2", rootSha256: binding.sourceRootSha256 },
      },
      {
        ...options,
        isCurrent: () => {
          current();
          return true;
        },
      },
    );
  } catch (error) {
    current();
    if (error instanceof ImportMappingDraftError && error.code === "missing") unavailable();
    throw error;
  }
  current();
  try {
    store = await options.createStore(signal);
    current();
    const snapshot = store,
      index = createImportMappingCatalogIndex(snapshot),
      rootBytes = encodeArchiveMetadata(draft.root, IMPORT_MAPPING_LIMITS.rootBytes);
    for (const stream of ["catalog", "rules"] as const) {
      const summary = createImportMappingStreamSummary(stream);
      let ordinal = 0;
      for await (const raw of storage.pages(scope, draft.draftId, stream)) {
        current();
        const bytes = Uint8Array.from(raw),
          page = summary.accept(bytes);
        if (
          ordinal >= draft.root[stream].pages ||
          !(await snapshot.insert(`page/${stream}/${ordinalKey(ordinal++)}`, bytes))
        )
          conflict();
        current();
        if (page.stream === "rules")
          for (const rule of page.records) {
            if (
              !(await snapshot.insert(
                "rule/" + ordinalKey(rule.ordinal),
                encodeArchiveMetadata(rule, IMPORT_MAPPING_LIMITS.pageBytes),
              ))
            )
              conflict();
            current();
          }
      }
      if (!sameSummary(summary.finish(), draft.root[stream])) conflict();
    }
    async function* pages(stream: "catalog" | "rules") {
      for (let n = 0; n < draft.root[stream].pages; n++) {
        current();
        const bytes = await snapshot.get(`page/${stream}/${ordinalKey(n)}`);
        current();
        if (!bytes) unavailable();
        yield bytes;
      }
    }
    await verifyImportMappingManifest(
      draft.root,
      { catalog: pages("catalog"), rules: pages("rules") },
      { signal, catalogIndex: index },
    );
    current();
    const after = await storage.readHeader(scope, draft.draftId);
    current();
    if (
      !after?.rootBytes ||
      after.revision !== draft.revision ||
      hashImportMappingRoot(draft.root) !== binding.mappingRootSha256 ||
      after.source.kind !== draft.root.source.kind ||
      after.source.rootSha256 !== draft.root.source.rootSha256 ||
      after.rootBytes.length !== rootBytes.length ||
      !after.rootBytes.every((value, n) => value === rootBytes[n])
    )
      conflict();
    const { review } = await readApi.call(readImportMappingReview, {
      params: { reviewId: binding.mappingReviewId },
      signal,
      isCurrent: () => {
        current();
        return true;
      },
    });
    current();
    if (
      review.id !== binding.mappingReviewId ||
      review.sourceJournalId !== binding.sourceJournalId ||
      review.state !== "declared" ||
      review.rootSha256 !== binding.mappingRootSha256 ||
      hashImportMappingRoot(review.root) !== binding.mappingRootSha256 ||
      !sameSummary(review.catalog, draft.root.catalog) ||
      !sameSummary(review.rules, draft.root.rules)
    )
      conflict();
    const verification = await inspectImportMappingVerification(
      readApi,
      {
        reviewId: binding.mappingReviewId,
        sourceJournalId: binding.sourceJournalId,
        rootSha256: binding.mappingRootSha256,
      },
      {
        signal,
        isCurrent: () => {
          current();
          return true;
        },
      },
    );
    current();
    if (
      verification.state !== "verified" ||
      verification.phase !== "complete" ||
      verification.revision !== binding.verifiedIndexRevision ||
      verification.sourceItems !== sourceItems ||
      verification.catalogRecords !== draft.root.catalog.records ||
      verification.ruleRecords !== draft.root.rules.records
    )
      conflict();
    signal?.addEventListener("abort", aborted, { once: true });
    current();
    return {
      binding,
      reference: draft.reference,
      root: draft.root,
      verification,
      async rulePage(offset = 0): Promise<FrozenSourceMappingRulePage> {
        current();
        if (
          running ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset > draft.root.rules.records
        )
          conflict();
        const task = (async () => {
          const rows: FrozenSourceMappingRulePage["rows"] = [];
          for (let n = offset; n < draft.root.rules.records && rows.length < 20; n++) {
            current();
            const raw = await snapshot.get("rule/" + ordinalKey(n));
            current();
            if (!raw) unavailable();
            const rule = checkImportMappingRule(
                draft.root.source,
                decodeArchiveMetadata(raw, IMPORT_MAPPING_LIMITS.pageBytes) as ImportMappingRule,
              ),
              catalog = await index.get(
                importMappingSelectorHash(draft.root.source, rule.selector),
              );
            current();
            if (rule.ordinal !== n || !catalog) conflict();
            const row = { rule, catalog };
            try {
              encodeArchiveMetadata({ rows: [...rows, row] }, IMPORT_MAPPING_LIMITS.pageBytes);
            } catch (error) {
              if (!rows.length) throw error;
              break;
            }
            rows.push(row);
          }
          current();
          return {
            rows,
            offset,
            nextOffset:
              offset + rows.length < draft.root.rules.records ? offset + rows.length : null,
          };
        })();
        running = task;
        try {
          return await task;
        } finally {
          if (running === task) running = null;
        }
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
export type SourceMappingFrozenReview = Awaited<ReturnType<typeof readSourceMappingFrozenReview>>;
