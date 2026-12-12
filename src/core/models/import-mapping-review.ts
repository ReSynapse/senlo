/** Human mapping choices are durable declarations, never publication authority.
 * Only bounded pages enter signals; ordered edits use an owned shadow index. */
import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { z } from "zod";
import { errorMessage } from "../api/client.ts";
import type { ArchiveStore, ArchiveStoreFactory } from "../archive-store.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata } from "../archive-metadata.ts";
import {
  IMPORT_MAPPING_LIMITS,
  importMappingSource,
  importMappingRoot,
  importMappingCategoryDefinition,
  type ImportMappingSource,
  type ImportMappingCatalogRecord,
  type ImportMappingRule,
  type ImportMappingCategoryTarget,
  type ImportMappingRoot,
} from "../contracts/import-mapping.ts";
import {
  importMappingReviewReceipt,
  type ImportMappingReviewReceipt,
} from "../contracts/import-mapping-review.ts";
import {
  checkImportMappingCatalogRecord,
  checkImportMappingRule,
  categoryDefinitionHash,
  packImportMappingPages,
  createImportMappingStreamSummary,
  decodeImportMappingRoot,
  hashImportMappingRoot,
  verifyImportMappingManifest,
  type ImportMappingCatalogIndex,
} from "../import-mapping-manifest.ts";
import {
  ImportMappingDraftError,
  encodeImportMappingRecovery,
  decodeImportMappingRecovery,
  saveImportMappingDraft,
  readImportMappingDraft,
  type ImportMappingDraftStorage,
  type ImportMappingDraftOptions,
} from "../import-mapping-draft.ts";
import {
  encodeImportMappingPending,
  decodeImportMappingPending,
  type ImportMappingPendingStore,
} from "../import-mapping-pending.ts";
import type { ImportMappingRetentionInput } from "../import-mapping-retention.ts";
import type {
  ImportMappingVerificationInput,
  ImportMappingVerificationOptions,
} from "../import-mapping-verification.ts";
import {
  importMappingVerificationReceipt,
  type ImportMappingVerificationReceipt,
} from "../contracts/import-mapping-verification.ts";

export interface ImportMappingReviewAuthority {
  scope: string;
  key: string;
  canManage: boolean;
}
export interface ImportMappingReviewSource {
  binding: ImportMappingSource;
  /** Present only for the source-v2 declaration retention API. */
  sourceJournalId?: string;
  /** Immutable complete inventory snapshot, not a display name. */
  catalogSnapshot: string;
}
export interface ImportMappingCatalogQuery {
  scope: string;
  source: ImportMappingSource;
  snapshot: string;
  after: string | null;
  limit: 64;
  signal: AbortSignal;
}
export interface ImportMappingCatalogPage {
  scope: string;
  source: ImportMappingSource;
  snapshot: string;
  records: ImportMappingCatalogRecord[];
  nextCursor: string | null;
}
export interface ImportMappingDestination {
  id: string;
  name: string;
  description: string;
  color: ImportMappingCategoryTarget["color"];
}
export interface ImportMappingReviewPorts {
  catalog: {
    /** Complete, stable globally selector-hash ordered pages, or refuse. */
    page(query: ImportMappingCatalogQuery): Promise<ImportMappingCatalogPage>;
    get(
      query: Omit<ImportMappingCatalogQuery, "after" | "limit"> & { selectorSha256: string },
    ): Promise<
      Omit<ImportMappingCatalogPage, "records" | "nextCursor"> & {
        record: ImportMappingCatalogRecord | null;
      }
    >;
  };
  destinations: {
    page(query: { scope: string; after: string | null; limit: 20; signal: AbortSignal }): Promise<{
      scope: string;
      destinations: ImportMappingDestination[];
      nextCursor: string | null;
    }>;
    get(query: {
      scope: string;
      id: string;
      signal: AbortSignal;
    }): Promise<{ scope: string; destination: ImportMappingDestination | null }>;
  };
  drafts: ImportMappingDraftStorage;
  pending: ImportMappingPendingStore;
  createStore: ArchiveStoreFactory;
  createCatalogIndex(): Promise<ImportMappingCatalogIndex & { dispose(): Promise<void> }>;
  newId(): string;
  /** Explicit server verification is separate from retention and publication. */
  verification?: {
    available: ReadonlySignal<boolean>;
    inspect(
      input: ImportMappingVerificationInput,
      options: ImportMappingVerificationOptions,
    ): Promise<ImportMappingVerificationReceipt>;
    verify(
      input: ImportMappingVerificationInput,
      options: ImportMappingVerificationOptions,
    ): Promise<ImportMappingVerificationReceipt>;
  };
  /** Adapters may curry the real retention helpers. Neither method publishes. */
  retention?: {
    available: ReadonlySignal<boolean>;
    inspect(
      input: ImportMappingRetentionInput,
      options: ImportMappingDraftOptions,
    ): Promise<ImportMappingReviewReceipt | null>;
    retain(
      input: ImportMappingRetentionInput,
      options: ImportMappingDraftOptions,
    ): Promise<ImportMappingReviewReceipt>;
  };
}
export type ImportMappingRuleInput = {
  selectorSha256: string;
  when: ImportMappingRule["when"];
  action: Omit<ImportMappingRule["action"], "category"> & {
    category?: { kind: "preserve" } | { kind: "clear" } | { kind: "set"; id: string };
  };
};
type Saved = Awaited<ReturnType<typeof saveImportMappingDraft>>;
type Snapshot = { store: ArchiveStore; root: ImportMappingRoot };
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const key = (ordinal: number) => "rule/" + String(ordinal).padStart(16, "0");
const pageKey = (stream: "catalog" | "rules", ordinal: number) =>
  stream + "/" + String(ordinal).padStart(16, "0");
function immutable<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}
function invalid(): never {
  throw new ImportMappingDraftError("invalid");
}
function same(left: unknown, right: unknown) {
  const a = encodeArchiveMetadata(left, IMPORT_MAPPING_LIMITS.rootBytes),
    b = encodeArchiveMetadata(right, IMPORT_MAPPING_LIMITS.rootBytes);
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
function destination(value: ImportMappingDestination) {
  const { id, ...definition } = value;
  if (typeof id !== "string" || !id || id.length > 64) invalid();
  return { id, ...importMappingCategoryDefinition.parse(definition) };
}

export const ImportMappingReviewModel = createModel(
  (
    ports: ImportMappingReviewPorts,
    authority: ReadonlySignal<ImportMappingReviewAuthority | null>,
    source: ReadonlySignal<ImportMappingReviewSource | null>,
  ) => {
    const catalogPage = signal<ImportMappingCatalogRecord[]>([]),
      catalogCursor = signal<string | null>(null),
      destinations = signal<ImportMappingDestination[]>([]),
      destinationCursor = signal<string | null>(null),
      rules = signal<ImportMappingRule[]>([]),
      rulesOffset = signal(0),
      ruleCount = signal(0),
      saved = signal<Saved | null>(null),
      pending = signal<string | null>(null),
      pendingComplete = signal(false),
      canRetryPending = signal(false),
      retained = signal<ImportMappingReviewReceipt | null>(null),
      verification = signal<ImportMappingVerificationReceipt | null>(null),
      approved = signal(false),
      dirty = signal(false),
      /** Changes synchronously before an action can replace/edit choices. Frozen
       * publication reviews observe this even when a reorder keeps the count. */
      editRevision = signal(0),
      busy = signal(false),
      error = signal<string | null>(null),
      notice = signal(""),
      opened = signal(false),
      needsRetentionRead = signal(false);
    let version = 0,
      closed = false,
      active = "",
      controller = new AbortController(),
      working: ArchiveStore | null = null,
      snapshot: Snapshot | null = null,
      baseline: string | null = null,
      approvalReference: string | null = null,
      verificationVersion = 0,
      verificationController: AbortController | null = null;
    const identity = () => {
      const owner = authority.peek(),
        selected = source.peek();
      return owner && selected && owner.canManage ? JSON.stringify({ owner, selected }) : "";
    };
    const context = computed(() => {
      const owner = authority.value,
        selected = source.value;
      return owner && selected && owner.canManage ? JSON.stringify({ owner, selected }) : "";
    });
    const editable = computed(
      () => !!context.value && opened.value && !busy.value && !pending.value,
    );
    const canSave = computed(() => editable.value && dirty.value);
    const canRetain = computed(
      () =>
        !!context.value &&
        !busy.value &&
        !dirty.value &&
        !pending.value &&
        !!saved.value &&
        approved.value &&
        !needsRetentionRead.value &&
        !!ports.retention?.available.value &&
        source.value?.binding.kind === "source-v2" &&
        !!source.value.sourceJournalId,
    );
    const canVerify = computed(
      () =>
        !!context.value &&
        !busy.value &&
        !dirty.value &&
        !pending.value &&
        !!saved.value &&
        retained.value?.state === "declared" &&
        !needsRetentionRead.value &&
        !!ports.verification?.available.value &&
        source.value?.binding.kind === "source-v2" &&
        !!source.value.sourceJournalId,
    );
    const outcome = computed(() =>
      retained.value?.state === "declared"
        ? "retained-verification-pending"
        : saved.value && !dirty.value
          ? "local-choices"
          : dirty.value
            ? "unsaved-choices"
            : "none",
    );
    function check(v: number) {
      if (closed || v !== version || controller.signal.aborted || !active || identity() !== active)
        throw new ImportMappingDraftError("aborted");
    }
    function capture(v: number) {
      check(v);
      const owner = authority.peek()!,
        selected = source.peek()!;
      if (
        !owner.scope ||
        owner.scope.length > 512 ||
        !selected.catalogSnapshot ||
        selected.catalogSnapshot.length > 512
      )
        invalid();
      const checked = {
        binding: importMappingSource.parse(selected.binding),
        catalogSnapshot: selected.catalogSnapshot,
        ...(selected.sourceJournalId
          ? { sourceJournalId: z.uuid().parse(selected.sourceJournalId) }
          : {}),
      };
      return { scope: owner.scope, selected: checked, signal: controller.signal };
    }
    const options = (v: number): ImportMappingDraftOptions => ({
      signal: controller.signal,
      isCurrent: () => {
        try {
          check(v);
          return true;
        } catch {
          return false;
        }
      },
      createCatalogIndex: ports.createCatalogIndex,
    });
    function disapprove() {
      approved.value = false;
      approvalReference = null;
      retained.value = null;
      verification.value = null;
    }
    function release(store: ArchiveStore | null) {
      if (store) void store.dispose().catch(() => {});
    }
    function reset() {
      release(working);
      release(snapshot?.store ?? null);
      working = null;
      snapshot = null;
      baseline = null;
      catalogPage.value = [];
      catalogCursor.value = null;
      destinations.value = [];
      destinationCursor.value = null;
      rules.value = [];
      rulesOffset.value = 0;
      ruleCount.value = 0;
      saved.value = null;
      pending.value = null;
      pendingComplete.value = false;
      canRetryPending.value = false;
      opened.value = false;
      dirty.value = false;
      needsRetentionRead.value = false;
      disapprove();
      busy.value = false;
      error.value = null;
      notice.value = "";
    }
    effect(() => {
      const next = context.value;
      version++;
      controller.abort();
      controller = new AbortController();
      active = next;
      reset();
      return () => {
        version++;
        controller.abort();
      };
    });
    effect(() => {
      // Availability is a generation, not just a present-time boolean. A
      // capability that disappears and returns cannot adopt a held old reply.
      void ports.verification?.available.value;
      verificationVersion++;
      verificationController?.abort();
      verificationController = null;
      verification.value = null;
      return () => {
        verificationVersion++;
        verificationController?.abort();
        verificationController = null;
      };
    });
    effect(() => () => {
      closed = true;
      version++;
      controller.abort();
      active = "";
      reset();
    });
    async function run(work: (v: number) => Promise<boolean>) {
      if (closed || busy.peek() || !identity() || identity() !== active) return false;
      const v = version;
      busy.value = true;
      error.value = null;
      notice.value = "";
      try {
        const result = await work(v);
        check(v);
        return result;
      } catch (caught) {
        if (v === version && !closed && identity() === active) {
          error.value = errorMessage(caught);
        }
        return false;
      } finally {
        if (v === version && !closed) busy.value = false;
      }
    }
    async function checkedCatalog(v: number, after: string | null) {
      const c = capture(v),
        result = await ports.catalog.page({
          scope: c.scope,
          source: c.selected.binding,
          snapshot: c.selected.catalogSnapshot,
          after,
          limit: 64,
          signal: c.signal,
        });
      check(v);
      if (
        result.scope !== c.scope ||
        !same(result.source, c.selected.binding) ||
        result.snapshot !== c.selected.catalogSnapshot ||
        result.records.length > 64
      )
        invalid();
      encodeArchiveMetadata(result, IMPORT_MAPPING_LIMITS.pageBytes);
      let previous = after ?? "";
      const records = result.records.map((record) => {
        const checked = checkImportMappingCatalogRecord(c.selected.binding, record);
        if (checked.selectorSha256 <= previous) invalid();
        previous = checked.selectorSha256;
        return checked;
      });
      if (
        result.nextCursor !== null &&
        (records.length === 0 || result.nextCursor !== records.at(-1)!.selectorSha256)
      )
        invalid();
      return { ...result, records };
    }
    async function exactSelector(v: number, id: string) {
      hash.parse(id);
      const c = capture(v),
        result = await ports.catalog.get({
          scope: c.scope,
          source: c.selected.binding,
          snapshot: c.selected.catalogSnapshot,
          selectorSha256: id,
          signal: c.signal,
        });
      check(v);
      if (
        result.scope !== c.scope ||
        !same(result.source, c.selected.binding) ||
        result.snapshot !== c.selected.catalogSnapshot ||
        !result.record
      )
        invalid();
      const record = checkImportMappingCatalogRecord(c.selected.binding, result.record);
      if (record.selectorSha256 !== id) invalid();
      return record;
    }
    async function listRules(v: number, offset = 0) {
      if (!working) invalid();
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > ruleCount.peek()) invalid();
      const page = await working.page({
        prefix: "rule/",
        ...(offset ? { after: key(offset - 1) } : {}),
        limit: 20,
      });
      check(v);
      const rows = page.records.map((record, i) => {
        const value = checkImportMappingRule(
          capture(v).selected.binding,
          decodeArchiveMetadata(record.bytes, IMPORT_MAPPING_LIMITS.pageBytes) as ImportMappingRule,
        );
        if (record.key !== key(offset + i) || value.ordinal !== offset + i) invalid();
        return value;
      });
      rules.value = immutable(rows);
      rulesOffset.value = offset;
      return true;
    }
    async function adoptRules(v: number, draft: Saved | null) {
      const next = await ports.createStore(controller.signal);
      try {
        check(v);
        let count = 0;
        if (draft) {
          const c = capture(v),
            before = await ports.drafts.readHeader(c.scope, draft.draftId);
          check(v);
          if (
            !before?.rootBytes ||
            !same(before.source, draft.root.source) ||
            hashImportMappingRoot(decodeImportMappingRoot(before.rootBytes)) !==
              hashImportMappingRoot(draft.root)
          )
            throw new ImportMappingDraftError("conflict");
          const summary = createImportMappingStreamSummary("rules");
          for await (const bytes of ports.drafts.pages(c.scope, draft.draftId, "rules")) {
            check(v);
            const page = summary.accept(bytes);
            if (page.stream !== "rules") invalid();
            for (const rule of page.records) {
              if (
                rule.ordinal !== count ||
                !(await next.insert(
                  key(count++),
                  encodeArchiveMetadata(rule, IMPORT_MAPPING_LIMITS.pageBytes),
                ))
              )
                invalid();
              check(v);
            }
          }
          if (!same(summary.finish(), draft.root.rules))
            throw new ImportMappingDraftError("conflict");
          const after = await ports.drafts.readHeader(c.scope, draft.draftId);
          check(v);
          if (
            !after?.rootBytes ||
            after.revision !== before.revision ||
            !same(after.source, before.source) ||
            hashImportMappingRoot(decodeImportMappingRoot(after.rootBytes)) !==
              hashImportMappingRoot(draft.root)
          )
            throw new ImportMappingDraftError("conflict");
          const reference = await ports.drafts.readReference(c.scope);
          check(v);
          if (reference !== draft.reference) throw new ImportMappingDraftError("conflict");
        }
        check(v);
        const old = working;
        working = next;
        ruleCount.value = count;
        release(old);
        await listRules(v);
      } catch (caught) {
        if (working !== next) await next.dispose();
        throw caught;
      }
    }
    async function adoptPendingRules(v: number, staged: Snapshot) {
      const next = await ports.createStore(controller.signal);
      try {
        check(v);
        const summary = createImportMappingStreamSummary("rules");
        let count = 0;
        for (let i = 0; i < staged.root.rules.pages; i++) {
          const bytes = await staged.store.get(pageKey("rules", i));
          check(v);
          if (!bytes) invalid();
          const page = summary.accept(bytes);
          if (page.stream !== "rules") invalid();
          for (const rule of page.records) {
            if (
              rule.ordinal !== count ||
              !(await next.insert(
                key(count++),
                encodeArchiveMetadata(rule, IMPORT_MAPPING_LIMITS.pageBytes),
              ))
            )
              invalid();
            check(v);
          }
        }
        if (!same(summary.finish(), staged.root.rules)) invalid();
        check(v);
        const old = working;
        working = next;
        ruleCount.value = count;
        dirty.value = true;
        release(old);
        await listRules(v);
      } catch (caught) {
        if (working !== next) await next.dispose();
        throw caught;
      }
    }
    async function restore(v: number) {
      opened.value = false;
      saved.value = null;
      disapprove();
      const c = capture(v),
        rawPending = await ports.pending.readPending(c.scope);
      check(v);
      pending.value = rawPending;
      pendingComplete.value = false;
      canRetryPending.value = false;
      const current = await readImportMappingDraft(ports.drafts, c.scope, options(v));
      check(v);
      baseline = current?.reference ?? null;
      const matching = current && same(current.root.source, c.selected.binding) ? current : null;
      await adoptRules(v, matching);
      check(v);
      saved.value = matching;
      opened.value = true;
      dirty.value = !matching;
      if (rawPending) {
        const decoded = decodeImportMappingPending(rawPending, c.scope),
          next = decodeImportMappingRecovery(decoded.nextReference, c.scope);
        if (current?.reference === decoded.nextReference) {
          pendingComplete.value = true;
          notice.value = "Complete saved choices recovered. Finalize this save before editing.";
        } else {
          notice.value =
            "An unconfirmed save is retained. Recover it or explicitly discard that unsaved attempt before starting another review.";
          if (same(next.root.source, c.selected.binding)) {
            if (snapshot && same(snapshot.root, next.root)) canRetryPending.value = true;
            else await restoreSnapshot(v, next.draftId, next.root);
            if (canRetryPending.peek() && snapshot) await adoptPendingRules(v, snapshot);
          }
        }
      }
      return true;
    }
    async function restoreSnapshot(v: number, id: string, root: ImportMappingRoot) {
      // A partial successor cannot be called durable. Only complete exact pages
      // independently reverified on a fresh disk index permit same-ID retry.
      const c = capture(v),
        header = await ports.drafts.readHeader(c.scope, id);
      check(v);
      if (!header || !same(header.source, root.source)) return;
      if (
        header.rootBytes &&
        hashImportMappingRoot(decodeImportMappingRoot(header.rootBytes)) !==
          hashImportMappingRoot(root)
      )
        invalid();
      const next = await ports.createStore(controller.signal);
      let index: (ImportMappingCatalogIndex & { dispose(): Promise<void> }) | null = null;
      try {
        check(v);
        index = await ports.createCatalogIndex();
        check(v);
        const stream = (kind: "catalog" | "rules") =>
          (async function* () {
            let ordinal = 0;
            for await (const raw of ports.drafts.pages(c.scope, id, kind)) {
              check(v);
              const bytes = Uint8Array.from(raw);
              if (!(await next.insert(pageKey(kind, ordinal++), bytes))) invalid();
              check(v);
              yield bytes;
            }
          })();
        await verifyImportMappingManifest(
          root,
          { catalog: stream("catalog"), rules: stream("rules") },
          { signal: c.signal, catalogIndex: index },
        );
        check(v);
        const after = await ports.drafts.readHeader(c.scope, id);
        check(v);
        if (!after || after.revision !== header.revision || !same(after.source, header.source))
          invalid();
        release(snapshot?.store ?? null);
        snapshot = { store: next, root };
        canRetryPending.value = true;
      } catch (caught) {
        await next.dispose();
        check(v);
        if (caught instanceof ImportMappingDraftError && caught.code === "aborted") throw caught;
        notice.value =
          "The unconfirmed save could not be fully verified. Those edits have not been confirmed saved; discard this attempt to start a new review.";
      } finally {
        await index?.dispose();
      }
      check(v);
    }
    async function rewrite(
      v: number,
      change:
        | { kind: "put"; rule: ImportMappingRule; at: number }
        | { kind: "remove"; at: number }
        | { kind: "move"; from: number; to: number },
    ) {
      if (!working) invalid();
      const old = working,
        count = ruleCount.peek(),
        next = await ports.createStore(controller.signal);
      try {
        check(v);
        const newCount =
          change.kind === "put" && change.at === count
            ? count + 1
            : change.kind === "remove"
              ? count - 1
              : count;
        if (!Number.isSafeInteger(newCount) || newCount < 0) invalid();
        for (let ordinal = 0; ordinal < newCount; ordinal++) {
          check(v);
          let value: ImportMappingRule;
          if (change.kind === "put" && ordinal === change.at) value = change.rule;
          else {
            let from = ordinal;
            if (change.kind === "remove" && ordinal >= change.at) from++;
            if (change.kind === "move") {
              if (ordinal === change.to) from = change.from;
              else if (change.from < change.to && ordinal >= change.from && ordinal < change.to)
                from++;
              else if (change.from > change.to && ordinal > change.to && ordinal <= change.from)
                from--;
            }
            const bytes = await old.get(key(from));
            check(v);
            if (!bytes) invalid();
            value = checkImportMappingRule(
              capture(v).selected.binding,
              decodeArchiveMetadata(bytes, IMPORT_MAPPING_LIMITS.pageBytes) as ImportMappingRule,
            );
          }
          value = { ...value, ordinal };
          if (
            !(await next.insert(
              key(ordinal),
              encodeArchiveMetadata(value, IMPORT_MAPPING_LIMITS.pageBytes),
            ))
          )
            invalid();
          check(v);
        }
        working = next;
        ruleCount.value = newCount;
        dirty.value = true;
        disapprove();
        release(snapshot?.store ?? null);
        snapshot = null;
        release(old);
        return listRules(v, Math.min(rulesOffset.peek(), Math.max(0, newCount - 20)));
      } catch (caught) {
        if (working !== next) await next.dispose();
        throw caught;
      }
    }
    async function freezeSnapshot(v: number): Promise<Snapshot> {
      const c = capture(v),
        next = await ports.createStore(c.signal);
      async function* catalogRecords() {
        let after: string | null = null,
          ordinal = 0;
        do {
          const page = await checkedCatalog(v, after);
          for (const record of page.records) {
            if (record.ordinal !== ordinal++) invalid();
            yield record;
          }
          after = page.nextCursor;
        } while (after !== null);
      }
      async function* ruleRecords() {
        if (!working) invalid();
        for (let i = 0; i < ruleCount.peek(); i++) {
          const bytes = await working.get(key(i));
          check(v);
          if (!bytes) invalid();
          yield checkImportMappingRule(
            c.selected.binding,
            decodeArchiveMetadata(bytes, IMPORT_MAPPING_LIMITS.pageBytes) as ImportMappingRule,
          );
        }
      }
      try {
        const summaries = {
          catalog: createImportMappingStreamSummary("catalog"),
          rules: createImportMappingStreamSummary("rules"),
        };
        for (const stream of ["catalog", "rules"] as const) {
          const records = stream === "catalog" ? catalogRecords() : ruleRecords();
          for await (const page of packImportMappingPages({
            source: c.selected.binding,
            stream,
            records,
            signal: c.signal,
          })) {
            check(v);
            summaries[stream].accept(page.bytes);
            if (!(await next.insert(pageKey(stream, page.page.index), page.bytes))) invalid();
            check(v);
          }
        }
        const root = importMappingRoot.parse({
          format: "senlo-import-mapping-v1",
          encoding: "typed-tree-v1",
          source: c.selected.binding,
          precedence: "first-match-per-field-v1",
          policy: "mail-import-projection-v1",
          catalog: summaries.catalog.finish(),
          rules: summaries.rules.finish(),
        });
        return { store: next, root };
      } catch (caught) {
        await next.dispose();
        throw caught;
      }
    }
    async function persist(v: number, raw: string, staged: Snapshot) {
      const c = capture(v),
        intent = decodeImportMappingPending(raw, c.scope),
        next = decodeImportMappingRecovery(intent.nextReference, c.scope);
      if (!same(staged.root, next.root)) invalid();
      const pages = (stream: "catalog" | "rules") =>
        (async function* () {
          for (let i = 0; i < staged.root[stream].pages; i++) {
            const bytes = await staged.store.get(pageKey(stream, i));
            check(v);
            if (!bytes) invalid();
            yield bytes;
          }
        })();
      const result = await saveImportMappingDraft(
        ports.drafts,
        {
          scope: c.scope,
          draftId: next.draftId,
          root: staged.root,
          expectedReference: intent.expectedReference,
          catalog: pages("catalog"),
          rules: pages("rules"),
        },
        options(v),
      );
      check(v);
      if (result.reference !== intent.nextReference) invalid();
      await adoptRules(v, result);
      check(v);
      saved.value = immutable(result);
      baseline = result.reference;
      dirty.value = false;
      pendingComplete.value = true;
      canRetryPending.value = false;
      disapprove();
      // Save is itself the explicit finalize action. A lost clear receipt is read
      // back on recovery; it cannot allocate another identity.
      if (!(await ports.pending.clearPending(c.scope, raw)))
        throw new ImportMappingDraftError("conflict");
      check(v);
      pending.value = null;
      pendingComplete.value = false;
      release(staged.store);
      snapshot = null;
      notice.value = ports.verification?.available.peek()
        ? "Choices saved locally. Retain and verify them before publication review."
        : "Choices saved locally. Source verification and mapped import remain unavailable.";
      return true;
    }
    function checkedReceipt(v: number, value: ImportMappingReviewReceipt) {
      const c = capture(v),
        local = saved.peek();
      if (!local || !c.selected.sourceJournalId) invalid();
      const review = importMappingReviewReceipt.parse(value),
        rootSha256 = hashImportMappingRoot(local.root);
      if (
        review.id !== local.draftId ||
        review.sourceJournalId !== c.selected.sourceJournalId ||
        review.rootSha256 !== rootSha256 ||
        hashImportMappingRoot(review.root) !== rootSha256 ||
        review.state === "retired"
      )
        invalid();
      for (const stream of ["catalog", "rules"] as const) {
        const actual = review[stream],
          expected = local.root[stream];
        if (
          actual.pages > expected.pages ||
          actual.records > expected.records ||
          actual.bytes > expected.bytes ||
          (actual.pages === expected.pages && !same(actual, expected)) ||
          (review.state === "declared" && !same(actual, expected))
        )
          invalid();
      }
      return immutable(review);
    }
    function checkedVerification(v: number, value: ImportMappingVerificationReceipt) {
      const c = capture(v),
        local = saved.peek();
      if (!local || !c.selected.sourceJournalId) invalid();
      const receipt = importMappingVerificationReceipt.parse(value);
      if (
        receipt.id !== local.draftId ||
        receipt.sourceJournalId !== c.selected.sourceJournalId ||
        receipt.rootSha256 !== hashImportMappingRoot(local.root) ||
        (receipt.state === "verified") !== (receipt.phase === "complete") ||
        (receipt.state !== "pending" && receipt.revision < 1) ||
        receipt.catalogRecords > local.root.catalog.records ||
        receipt.ruleRecords > local.root.rules.records ||
        (receipt.state === "verified" &&
          (receipt.sourceItems < 1 ||
            receipt.catalogRecords !== local.root.catalog.records ||
            receipt.ruleRecords !== local.root.rules.records))
      )
        invalid();
      return immutable(receipt);
    }
    function verificationAction(advance: boolean) {
      if (!canVerify.peek()) return Promise.resolve(false);
      return run(async (v) => {
        const c = capture(v),
          local = saved.peek()!,
          epoch = verificationVersion,
          work = new AbortController(),
          port = ports.verification;
        if (!port || !c.selected.sourceJournalId) invalid();
        const abort = () => work.abort();
        c.signal.addEventListener("abort", abort, { once: true });
        verificationController = work;
        function current() {
          check(v);
          if (epoch !== verificationVersion || work.signal.aborted || !port!.available.peek())
            throw new ImportMappingDraftError("aborted");
        }
        try {
          current();
          approved.value = false;
          approvalReference = null;
          verification.value = null;
          const receipt = await port[advance ? "verify" : "inspect"](
            {
              reviewId: local.draftId,
              sourceJournalId: c.selected.sourceJournalId,
              rootSha256: hashImportMappingRoot(local.root),
            },
            {
              signal: work.signal,
              isCurrent: () => {
                try {
                  current();
                  return true;
                } catch {
                  return false;
                }
              },
              onProgress(value) {
                current();
                const checked = checkedVerification(v, value);
                // A terminal callback is progress until the explicit action has
                // returned successfully. It cannot expose publication review
                // during held work or after a later unknown outcome.
                if (checked.state !== "verified") verification.value = checked;
              },
            },
          );
          current();
          verification.value = checkedVerification(v, receipt);
          notice.value =
            receipt.state === "verified"
              ? "Mapping verified. Publication still needs a separate review."
              : "Verification progress read. Continue explicitly to verify this mapping.";
          return true;
        } finally {
          work.abort();
          c.signal.removeEventListener("abort", abort);
          if (verificationController === work) verificationController = null;
        }
      });
    }
    return {
      catalogPage,
      catalogCursor,
      destinations,
      destinationCursor,
      rules,
      rulesOffset,
      ruleCount,
      saved,
      pending,
      pendingComplete,
      canRetryPending,
      retained,
      verification,
      canVerify,
      inspectVerification: () => verificationAction(false),
      verify: () => verificationAction(true),
      approved,
      dirty,
      editRevision,
      busy,
      error,
      notice,
      opened,
      editable,
      canSave,
      canRetain,
      needsRetentionRead,
      outcome,
      /** No declaration receipt is a selector/category/publication proof. */
      readyToImport: computed(() => false),
      precedence: computed(() => "first-match-per-field-v1" as const),
      open() {
        editRevision.value++;
        return run(restore);
      },
      catalog(after: string | null = null) {
        return run(async (v) => {
          if (after !== null) hash.parse(after);
          const page = await checkedCatalog(v, after);
          catalogPage.value = immutable(page.records);
          catalogCursor.value = page.nextCursor;
          return true;
        });
      },
      categories(after: string | null = null) {
        return run(async (v) => {
          const c = capture(v);
          if (after !== null && (typeof after !== "string" || after.length > 512)) invalid();
          const result = await ports.destinations.page({
            scope: c.scope,
            after,
            limit: 20,
            signal: c.signal,
          });
          check(v);
          if (
            result.scope !== c.scope ||
            result.destinations.length > 20 ||
            (result.nextCursor !== null &&
              (typeof result.nextCursor !== "string" ||
                !result.nextCursor ||
                result.nextCursor.length > 512 ||
                result.nextCursor === after))
          )
            invalid();
          encodeArchiveMetadata(result, IMPORT_MAPPING_LIMITS.pageBytes);
          destinations.value = immutable(result.destinations.map(destination));
          destinationCursor.value = result.nextCursor;
          return true;
        });
      },
      rulePage(offset = 0) {
        return run((v) => listRules(v, offset));
      },
      putRule(input: ImportMappingRuleInput, at = ruleCount.peek()) {
        if (!editable.peek()) return Promise.resolve(false);
        editRevision.value++;
        // Capture nested text/actions before any provider/storage await.
        const frozen = JSON.parse(JSON.stringify(input)) as ImportMappingRuleInput;
        return run(async (v) => {
          if (!Number.isSafeInteger(at) || at < 0 || at > ruleCount.peek()) invalid();
          const c = capture(v),
            record = await exactSelector(v, frozen.selectorSha256);
          let category: ImportMappingRule["action"]["category"] =
            frozen.action.category?.kind === "set" ? undefined : frozen.action.category;
          if (frozen.action.category?.kind === "set") {
            const id = frozen.action.category.id;
            if (typeof id !== "string" || !id || id.length > 64) invalid();
            const result = await ports.destinations.get({ scope: c.scope, id, signal: c.signal });
            check(v);
            if (result.scope !== c.scope || !result.destination || result.destination.id !== id)
              invalid();
            const target = destination(result.destination);
            category = {
              kind: "set",
              target: {
                ...target,
                definitionSha256: categoryDefinitionHash({
                  name: target.name,
                  description: target.description,
                  color: target.color,
                }),
              },
            };
          }
          const rule = checkImportMappingRule(c.selected.binding, {
            ordinal: at,
            selector: record.selector,
            when: frozen.when,
            action: { ...frozen.action, ...(category ? { category } : {}) },
          } as ImportMappingRule);
          return rewrite(v, { kind: "put", rule, at });
        });
      },
      removeRule(at: number) {
        if (!editable.peek()) return Promise.resolve(false);
        editRevision.value++;
        return run((v) => {
          if (!Number.isSafeInteger(at) || at < 0 || at >= ruleCount.peek()) invalid();
          return rewrite(v, { kind: "remove", at });
        });
      },
      moveRule(from: number, to: number) {
        if (!editable.peek()) return Promise.resolve(false);
        editRevision.value++;
        return run((v) => {
          if (
            !Number.isSafeInteger(from) ||
            !Number.isSafeInteger(to) ||
            from < 0 ||
            to < 0 ||
            from >= ruleCount.peek() ||
            to >= ruleCount.peek()
          )
            invalid();
          return rewrite(v, { kind: "move", from, to });
        });
      },
      save() {
        if (!canSave.peek()) return Promise.resolve(false);
        editRevision.value++;
        return run(async (v) => {
          const c = capture(v),
            staged = await freezeSnapshot(v);
          check(v);
          release(snapshot?.store ?? null);
          snapshot = staged;
          const id = z.uuid().parse(ports.newId()),
            nextReference = encodeImportMappingRecovery(c.scope, id, staged.root),
            raw = encodeImportMappingPending(c.scope, {
              nextReference,
              expectedReference: baseline,
            });
          pending.value = raw;
          canRetryPending.value = true;
          disapprove();
          if (!(await ports.pending.compareExchangePending(c.scope, null, raw)))
            throw new ImportMappingDraftError("conflict");
          check(v);
          return persist(v, raw, staged);
        });
      },
      recoverPending() {
        editRevision.value++;
        return run(restore);
      },
      retryPending() {
        const raw = pending.peek(),
          staged = snapshot;
        if (!raw || !staged || !canRetryPending.peek()) return Promise.resolve(false);
        editRevision.value++;
        return run(async (v) => {
          const c = capture(v),
            actual = await ports.pending.readPending(c.scope);
          check(v);
          if (actual !== raw) throw new ImportMappingDraftError("conflict");
          return persist(v, raw, staged);
        });
      },
      finalizePending() {
        const raw = pending.peek();
        if (!raw || !pendingComplete.peek()) return Promise.resolve(false);
        editRevision.value++;
        return run(async (v) => {
          const c = capture(v),
            intent = decodeImportMappingPending(raw, c.scope),
            current = await readImportMappingDraft(ports.drafts, c.scope, options(v));
          check(v);
          if (
            current?.reference !== intent.nextReference ||
            !(await ports.pending.clearPending(c.scope, raw))
          )
            throw new ImportMappingDraftError("conflict");
          check(v);
          return restore(v);
        });
      },
      discardUnconfirmedSave() {
        const raw = pending.peek();
        if (!raw || pendingComplete.peek()) return Promise.resolve(false);
        editRevision.value++;
        return run(async (v) => {
          const c = capture(v);
          if (!(await ports.pending.abandonPending(c.scope, raw)))
            throw new ImportMappingDraftError("conflict");
          check(v);
          release(snapshot?.store ?? null);
          snapshot = null;
          return restore(v);
        });
      },
      approve() {
        if (!editable.peek() || dirty.peek() || !saved.peek()) return false;
        approvalReference = saved.peek()!.reference;
        approved.value = true;
        return true;
      },
      inspectRetention() {
        return run(async (v) => {
          const c = capture(v),
            local = saved.peek();
          if (
            !ports.retention?.available.peek() ||
            !local ||
            dirty.peek() ||
            pending.peek() ||
            !c.selected.sourceJournalId ||
            c.selected.binding.kind !== "source-v2"
          )
            return false;
          const receipt = await ports.retention.inspect(
            {
              scope: c.scope,
              reference: local.reference,
              sourceJournalId: c.selected.sourceJournalId,
            },
            options(v),
          );
          check(v);
          retained.value = receipt ? checkedReceipt(v, receipt) : null;
          verification.value = null;
          needsRetentionRead.value = false;
          approved.value = false;
          approvalReference = null;
          notice.value = receipt
            ? "Retained declaration read. Independent source/category verification is still pending."
            : "No retained declaration found. Review the same saved choices before an explicit retention request.";
          return true;
        });
      },
      retain() {
        if (!canRetain.peek()) return Promise.resolve(false);
        return run(async (v) => {
          const c = capture(v),
            local = saved.peek()!;
          if (
            approvalReference !== local.reference ||
            !ports.retention ||
            !c.selected.sourceJournalId
          )
            invalid();
          needsRetentionRead.value = true;
          approved.value = false;
          approvalReference = null;
          const receipt = checkedReceipt(
            v,
            await ports.retention.retain(
              {
                scope: c.scope,
                reference: local.reference,
                sourceJournalId: c.selected.sourceJournalId,
              },
              options(v),
            ),
          );
          check(v);
          if (receipt.state !== "declared") invalid();
          retained.value = receipt;
          needsRetentionRead.value = false;
          notice.value = "Declaration retained. It has not published or imported mapped mail.";
          return true;
        });
      },
      stop() {
        editRevision.value++;
        version++;
        controller.abort();
        controller = new AbortController();
        reset();
        active = identity();
      },
    };
  },
);
export type ImportMappingReviewModel = InstanceType<typeof ImportMappingReviewModel>;
