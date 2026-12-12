/** Explicit off-default source mapping journey shared by browser and native.
 * Effects invalidate private state; source/review/publication writes are actions. */
import {
  batch,
  computed,
  createModel,
  effect,
  signal,
  type ReadonlySignal,
} from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient, type CallArgs } from "../api/client.ts";
import type { Endpoint, EndpointResponse } from "../api/endpoint.ts";
import { createArchiveApi } from "../api/archive-rate-limit.ts";
import type { ArchiveFilePort } from "../archive-selection.ts";
import type { ArchiveStoreFactory } from "../archive-store.ts";
import type { ImportMappingDraftStorage } from "../import-mapping-draft.ts";
import type { ImportMappingPendingStore } from "../import-mapping-pending.ts";
import type { SourceMappingPublicationStorage } from "../source-mapping-publication-storage.ts";
import { createImportMappingCatalogIndex } from "../import-mapping-index.ts";
import {
  createSourceImportMappingCatalog,
  type SourceImportMappingCatalog,
} from "../import-mapping-source-catalog.ts";
import { importMappingSelectorHash } from "../import-mapping-manifest.ts";
import { bindImportMappingSourceRoot } from "../import-mapping-source.ts";
import { encodeArchiveMetadata } from "../archive-metadata.ts";
import {
  createImportMappingDestinations,
  type ImportMappingDestinationAuthority,
} from "../import-mapping-destinations.ts";
import {
  inspectImportMappingRetention,
  retainImportMappingDraft,
} from "../import-mapping-retention.ts";
import {
  inspectImportMappingVerification,
  verifyImportMappingReview,
} from "../import-mapping-verification.ts";
import { publishMappedSourcePlan } from "../source-mapped-publication-import.ts";
import { readMappedSourcePublication } from "../contracts/source-mapping-execution.ts";
import type { ImportMappingCatalogRecord, ImportMappingRule } from "../contracts/import-mapping.ts";
import { SOURCE_FOLDER_GROUPS, offeredTargets } from "../source-folder-mapping.ts";
import type { SourceFolder } from "../contracts/mail.ts";
import {
  ImportMappingReviewModel,
  type ImportMappingReviewSource,
  type ImportMappingRuleInput,
} from "./import-mapping-review.ts";
import { SourceMappingPublicationModel } from "./source-mapping-publication.ts";
import {
  readSourceMappingFrozenReview,
  type SourceMappingFrozenReview,
} from "../source-mapping-frozen-review.ts";
import type { SourceTransferModel } from "./source-transfer.ts";
import type { z } from "zod";

/** Exact original witnesses, including escaped controls and duplicate names. */
export function sourceMappingSelectorLabel(record: ImportMappingCatalogRecord) {
  const { selector, witness } = record;
  if (selector.kind === "proton-label-id" && witness && "labelId" in witness)
    return `Label ${JSON.stringify(witness.name)} · ID ${JSON.stringify(witness.labelId)} · parent ${JSON.stringify(witness.parentId)} · path ${JSON.stringify(witness.path)}`;
  if (selector.kind === "source-container" && witness && "path" in witness)
    return `${selector.mode === "exact-file" ? "File" : "Folder and descendants"} ${JSON.stringify(witness.path)}`;
  if (selector.kind === "source-folder-group")
    return `${selector.originFolder} origin / ${selector.folder}`;
  return JSON.stringify(selector);
}
export function sourceMappingRuleActions(rule: ImportMappingRule) {
  const result: string[] = [],
    action = rule.action;
  if (action.folder)
    result.push(
      action.folder.kind === "preserve" ? "Preserve folder" : `Folder: ${action.folder.value}`,
    );
  if (action.category)
    result.push(
      action.category.kind === "preserve"
        ? "Preserve category"
        : action.category.kind === "clear"
          ? "Clear category"
          : `Category: ${action.category.target.name}`,
    );
  if (action.unread)
    result.push(
      { preserve: "Preserve read state", read: "Mark read", unread: "Mark unread" }[action.unread],
    );
  if (action.starred)
    result.push(
      { preserve: "Preserve star state", starred: "Star", unstarred: "Remove star" }[
        action.starred
      ],
    );
  return result.join(" · ");
}
export interface SourceMappingJourneyPorts {
  drafts: ImportMappingDraftStorage;
  pending: ImportMappingPendingStore;
  publications: SourceMappingPublicationStorage;
  createStore: ArchiveStoreFactory;
  newId(): string;
  /** Yield between bounded catalog steps without owning a platform timer. */
  yield?(signal: AbortSignal): Promise<void>;
}
type FrozenReviewState = Pick<SourceMappingFrozenReview, "reference" | "root" | "verification"> & {
  publicationReference: string;
  rows: { rule: ImportMappingRule; label: string }[];
  offset: number;
  nextOffset: number | null;
};
type Report = z.output<typeof readMappedSourcePublication.response>;
function stopped(): never {
  throw Object.assign(new Error("Import review changed or stopped."), { name: "AbortError" });
}
function mismatch(): never {
  throw new ApiError(
    409,
    "mapping_journey_changed",
    "The source or saved request changed. Reopen the same journal before continuing.",
  );
}
/** Forward currentness into the real API's post-header dispatch check. */
function guardedApi(api: ApiClient, isCurrent: () => boolean): ApiClient {
  return {
    call<E extends Endpoint>(endpoint: E, ...args: CallArgs<E>): Promise<EndpointResponse<E>> {
      const input = args[0],
        previous = input?.isCurrent;
      return api.call(
        endpoint,
        ...([{ ...input, isCurrent: () => isCurrent() && previous?.() !== false }] as CallArgs<E>),
      );
    },
  };
}
const rootHash = (root: Parameters<typeof encodeArchiveMetadata>[0]) =>
  bindImportMappingSourceRoot("source-v2", encodeArchiveMetadata(root, 16384)).rootSha256;

export const SourceMappingJourneyModel = createModel(
  (
    api: ApiClient,
    source: SourceTransferModel,
    authority: ReadonlySignal<ImportMappingDestinationAuthority | null>,
    ports: SourceMappingJourneyPorts,
  ) => {
    const working = signal(false),
      error = signal<string | null>(null),
      progress = signal(""),
      reviewSource = signal<ImportMappingReviewSource | null>(null),
      report = signal<Report | null>(null),
      frozenReview = signal<FrozenReviewState | null>(null),
      ruleRows = signal<{ rule: ImportMappingRule; label: string }[]>([]),
      selectedSelector = signal<ImportMappingCatalogRecord | null>(null),
      originCondition = signal<"" | "inbox" | "sent" | "drafts">(""),
      folderCondition = signal<"" | SourceFolder>(""),
      folderAction = signal<"" | "preserve" | SourceFolder>(""),
      categoryAction = signal(""),
      unreadAction = signal<"" | "preserve" | "read" | "unread">(""),
      starredAction = signal<"" | "preserve" | "starred" | "unstarred">("");
    let closed = false,
      generation = 0,
      controller = new AbortController(),
      catalog: SourceImportMappingCatalog | null = null,
      frozen: SourceMappingFrozenReview | null = null;
    const available = computed(() => !!authority.value?.canManage),
      context = computed(() =>
        JSON.stringify({ authority: authority.value, plan: source.selectedPlanKey.value }),
      );
    const transport = createArchiveApi(api, {
      progress: (message) => {
        if (!closed) progress.value = message;
      },
    });
    const liveApi: ApiClient = {
      async call<E extends Endpoint>(
        endpoint: E,
        ...args: CallArgs<E>
      ): Promise<EndpointResponse<E>> {
        const input = args[0],
          captured = generation,
          lifetime = controller.signal,
          request = new AbortController(),
          abort = () => request.abort();
        lifetime.addEventListener("abort", abort, { once: true });
        input?.signal?.addEventListener("abort", abort, { once: true });
        if (lifetime.aborted || input?.signal?.aborted) abort();
        try {
          return await transport.call(
            endpoint,
            ...([
              {
                ...input,
                signal: request.signal,
                isCurrent: () =>
                  !closed &&
                  captured === generation &&
                  !request.signal.aborted &&
                  !!authority.peek()?.canManage &&
                  input?.isCurrent?.() !== false,
              },
            ] as CallArgs<E>),
          );
        } finally {
          request.abort();
          lifetime.removeEventListener("abort", abort);
          input?.signal?.removeEventListener("abort", abort);
        }
      },
    };
    const createIndex = async () =>
      createImportMappingCatalogIndex(await ports.createStore(controller.signal));
    const review = new ImportMappingReviewModel(
      {
        catalog: {
          page: (query) => {
            if (!catalog) mismatch();
            return catalog.catalog.page(query);
          },
          get: (query) => {
            if (!catalog) mismatch();
            return catalog.catalog.get(query);
          },
        },
        destinations: createImportMappingDestinations(liveApi, authority),
        drafts: ports.drafts,
        pending: ports.pending,
        createStore: ports.createStore,
        createCatalogIndex: createIndex,
        newId: ports.newId,
        retention: {
          available,
          inspect: async (input, options) =>
            (
              await inspectImportMappingRetention(
                guardedApi(liveApi, () => options.isCurrent?.() !== false),
                ports.drafts,
                input,
                options,
              )
            ).review,
          retain: (input, options) =>
            retainImportMappingDraft(
              guardedApi(liveApi, () => options.isCurrent?.() !== false),
              ports.drafts,
              input,
              options,
            ),
        },
        verification: {
          available,
          inspect: (input, options) =>
            inspectImportMappingVerification(
              guardedApi(liveApi, () => options.isCurrent?.() !== false),
              input,
              options,
            ),
          verify: (input, options) =>
            verifyImportMappingReview(
              guardedApi(liveApi, () => options.isCurrent?.() !== false),
              input,
              options,
            ),
        },
      },
      authority,
      reviewSource,
    );
    const publicationSource = computed(() => {
      const job = source.job.value,
        selected = source.summary.value,
        planKey = source.selectedPlanKey.value;
      if (!job) return null;
      const root = rootHash(job.root);
      return {
        sourceJournalId: job.id,
        sourceRootSha256: root,
        mailboxId: job.mailboxId,
        planKey: selected && rootHash(selected) === root ? planKey : null,
      };
    });
    const savedReview = computed(() => {
      const historical = frozenReview.value,
        dirty = review.dirty.value,
        pending = review.pending.value,
        saved = review.saved.value,
        verification = review.verification.value;
      if (historical)
        return { reference: historical.reference, verification: historical.verification };
      return !dirty && !pending && saved ? { reference: saved.reference, verification } : null;
    });
    const publication = new SourceMappingPublicationModel(
      liveApi,
      {
        available,
        storage: ports.publications,
        newId: ports.newId,
        async publish(binding, options) {
          const key = source.selectedPlanKey.peek();
          if (!key) mismatch();
          const result = await source.withPlan(
            key,
            async (lease) =>
              publishMappedSourcePlan(lease.api, {
                plan: lease.plan,
                publication: binding,
                signal: lease.signal,
                progress: options.progress,
              }),
            options,
          );
          if (!result) mismatch();
          return result;
        },
      },
      authority,
      publicationSource,
      savedReview,
    );
    function clearFrozenReview() {
      // The editor may fall back to byte-identical clean verified choices. That
      // equality cannot retain approval across an explicit edit/identity action.
      publication.approved.value = false;
      const previous = frozen;
      frozen = null;
      frozenReview.value = null;
      if (previous) void previous.dispose().catch(() => undefined);
    }
    const frozenIdentity = computed(() =>
      JSON.stringify({
        context: context.value,
        publication: publication.durable.value?.reference ?? null,
        editor: review.editRevision.value,
      }),
    );
    effect(() => {
      void frozenIdentity.value;
      clearFrozenReview();
    });
    const busy = computed(
      () => working.value || source.busy.value || review.busy.value || publication.busy.value,
    );
    function clearForm() {
      batch(() => {
        selectedSelector.value = null;
        originCondition.value = "";
        folderCondition.value = "";
        folderAction.value = "";
        categoryAction.value = "";
        unreadAction.value = "";
        starredAction.value = "";
      });
    }
    function releaseCatalog() {
      const previous = catalog;
      catalog = null;
      reviewSource.value = null;
      ruleRows.value = [];
      if (previous) void previous.dispose().catch(() => undefined);
    }
    effect(() => {
      void context.value;
      generation++;
      controller.abort();
      controller = new AbortController();
      releaseCatalog();
      clearForm();
      report.value = null;
      working.value = false;
      error.value = null;
      progress.value = "";
      return () => {
        generation++;
        controller.abort();
      };
    });
    effect(() => {
      const job = source.job.value,
        selected = reviewSource.value;
      if (
        selected &&
        (!job ||
          job.id !== selected.sourceJournalId ||
          rootHash(job.root) !== selected.binding.rootSha256)
      ) {
        releaseCatalog();
        clearForm();
      }
    });
    effect(() => {
      void publicationSource.value;
      void publication.durable.value?.reference;
      report.value = null;
    });
    effect(() => () => {
      closed = true;
      generation++;
      controller.abort();
      clearFrozenReview();
      releaseCatalog();
      // Nested model effects are captured and disposed by this model.
    });
    async function action(work: (check: () => void, signal: AbortSignal) => Promise<boolean>) {
      if (closed || busy.peek() || !authority.peek()?.canManage) return false;
      const captured = generation,
        signal = controller.signal;
      const check = () => {
        if (closed || captured !== generation || signal.aborted || !authority.peek()?.canManage)
          stopped();
      };
      working.value = true;
      error.value = null;
      try {
        check();
        const result = await work(check, signal);
        check();
        return result;
      } catch (caught) {
        if (!closed && captured === generation && !signal.aborted)
          error.value = errorMessage(caught);
        return false;
      } finally {
        if (captured === generation && !closed) working.value = false;
      }
    }
    const folderTargets = computed(() =>
      (() => {
        const group = SOURCE_FOLDER_GROUPS.find(
          (group) =>
            group.originFolder === originCondition.value && group.from === folderCondition.value,
        );
        // Archive is retired (ADR 0250); a rule never sends mail there.
        return group ? offeredTargets(group).filter((target) => target !== "archive") : [];
      })(),
    );
    effect(() => {
      const targets = folderTargets.value,
        selected = folderAction.value;
      if (selected && selected !== "preserve" && !(targets as readonly string[]).includes(selected))
        folderAction.value = "";
    });
    async function hydrateRules(check: () => void) {
      const selected = reviewSource.peek(),
        owner = authority.peek(),
        current = catalog;
      if (!selected || !owner || !current) mismatch();
      const rows: { rule: ImportMappingRule; label: string }[] = [];
      for (const rule of review.rules.peek()) {
        check();
        const result = await current.catalog.get({
          scope: owner.scope,
          source: selected.binding,
          snapshot: selected.catalogSnapshot,
          selectorSha256: importMappingSelectorHash(selected.binding, rule.selector),
          signal: controller.signal,
        });
        check();
        if (!result.record) mismatch();
        rows.push({ rule, label: sourceMappingSelectorLabel(result.record) });
      }
      ruleRows.value = rows;
    }
    function reviewAction(work: () => Promise<boolean>, hydrate = false) {
      return action(async (check) => {
        const result = await work();
        check();
        if (result && hydrate) await hydrateRules(check);
        return result;
      });
    }
    return {
      review,
      publication,
      busy,
      error,
      progress,
      report,
      frozenReview,
      reviewSource,
      ruleRows,
      hasSource: computed(() => !!publicationSource.value),
      inspectFiles(files: ArchiveFilePort) {
        return !busy.peek() ? source.inspect(files) : Promise.resolve(false);
      },
      retainOriginals() {
        return !busy.peek() ? source.retainOriginals() : Promise.resolve(false);
      },
      openSource(id: string) {
        return !busy.peek() ? source.openOriginals(id) : Promise.resolve(false);
      },
      refreshSource() {
        return !busy.peek() ? source.refreshOriginals() : Promise.resolve(false);
      },
      previewPage(next = false) {
        return !busy.peek() ? source.previewPage(next) : Promise.resolve(false);
      },
      record(ordinal: number) {
        return !busy.peek() ? source.record(ordinal) : Promise.resolve(null);
      },
      unknownPage(next = false) {
        return !busy.peek() ? source.unknownPage(next) : Promise.resolve(false);
      },
      stopLocally() {
        generation++;
        controller.abort();
        controller = new AbortController();
        source.stop();
        clearFrozenReview();
        review.stop();
        releaseCatalog();
        clearForm();
        source.originalsApproved.value = false;
        publication.approved.value = false;
        report.value = null;
        working.value = false;
        progress.value = "";
      },
      selectedSelector,
      originCondition,
      folderCondition,
      folderAction,
      categoryAction,
      unreadAction,
      starredAction,
      folderTargets,
      canBuildCatalog: computed(
        () =>
          !!available.value &&
          !busy.value &&
          !!source.selectedPlanKey.value &&
          source.job.value?.state === "source_verified" &&
          source.job.value?.items.state === "verified" &&
          !!source.summary.value &&
          rootHash(source.summary.value) === rootHash(source.job.value.root),
      ),
      select(record: ImportMappingCatalogRecord) {
        if (busy.peek() || !review.editable.peek()) return false;
        clearForm();
        selectedSelector.value = record;
        if (record.selector.kind === "source-folder-group") {
          originCondition.value = record.selector.originFolder;
          folderCondition.value = record.selector.folder;
        }
        return true;
      },
      addRule() {
        const selected = selectedSelector.peek();
        if (!selected || !review.editable.peek()) return Promise.resolve(false);
        const category = categoryAction.peek(),
          folder = folderAction.peek();
        const input: ImportMappingRuleInput = {
          selectorSha256: selected.selectorSha256,
          when: {
            originFolder: originCondition.peek() || null,
            folder: folderCondition.peek() || null,
          },
          action: {
            ...(folder
              ? {
                  folder:
                    folder === "preserve"
                      ? { kind: "preserve" as const }
                      : { kind: "set" as const, value: folder },
                }
              : {}),
            ...(category
              ? {
                  category:
                    category === "preserve" || category === "clear"
                      ? { kind: category }
                      : { kind: "set" as const, id: category.slice(3) },
                }
              : {}),
            ...(unreadAction.peek()
              ? { unread: unreadAction.peek() as "preserve" | "read" | "unread" }
              : {}),
            ...(starredAction.peek()
              ? { starred: starredAction.peek() as "preserve" | "starred" | "unstarred" }
              : {}),
          },
        };
        return action(async (check) => {
          const result = await review.putRule(input);
          check();
          if (result) {
            await hydrateRules(check);
            clearForm();
          }
          return result;
        });
      },
      buildCatalog() {
        return action(async (check, signal) => {
          const job = source.job.peek(),
            key = source.selectedPlanKey.peek(),
            owner = authority.peek(),
            capturedGeneration = generation;
          if (!job || !key || !owner || job.items.state !== "verified") mismatch();
          releaseCatalog();
          const complete = await source.withPlan(
            key,
            async (lease) => {
              const next = await createSourceImportMappingCatalog(lease.plan, {
                scope: owner.scope,
                createStore: ports.createStore,
                signal: lease.selectionSignal,
                isCurrent: lease.isSelected,
              });
              lease.onRelease(() => next.dispose());
              try {
                while (!next.complete) {
                  check();
                  if (!lease.isCurrent()) stopped();
                  const step = await next.step();
                  check();
                  progress.value = `Reviewing original selectors: ${step.candidates} (${step.phase}).`;
                  await ports.yield?.(signal);
                }
                check();
                return next;
              } catch (caught) {
                await next.dispose();
                throw caught;
              }
            },
            { signal, isCurrent: () => generation === capturedGeneration && !signal.aborted },
          );
          check();
          if (!complete) mismatch();
          if (
            source.job.peek()?.id !== job.id ||
            rootHash(job.root) !== complete.binding.rootSha256
          ) {
            await complete.dispose();
            mismatch();
          }
          catalog = complete;
          reviewSource.value = {
            binding: complete.binding,
            catalogSnapshot: complete.snapshot,
            sourceJournalId: job.id,
          };
          if (!(await review.open())) return false;
          check();
          if (!(await review.catalog())) return false;
          check();
          const categories = await review.categories();
          check();
          if (categories) await hydrateRules(check);
          return categories;
        });
        // The plan lease also captures and latches owner/selection currentness.
      },
      catalog: (after: string | null = null) => reviewAction(() => review.catalog(after)),
      categories: (after: string | null = null) => reviewAction(() => review.categories(after)),
      rulePage: (offset = 0) => reviewAction(() => review.rulePage(offset), true),
      removeRule: (at: number) => reviewAction(() => review.removeRule(at), true),
      moveRule: (from: number, to: number) => reviewAction(() => review.moveRule(from, to), true),
      save: () => reviewAction(() => review.save()),
      recoverPending: () => reviewAction(() => review.recoverPending(), true),
      retryPending: () => reviewAction(() => review.retryPending()),
      finalizePending: () => reviewAction(() => review.finalizePending(), true),
      discardUnconfirmedSave: () => reviewAction(() => review.discardUnconfirmedSave(), true),
      inspectRetention: () => reviewAction(() => review.inspectRetention()),
      retain: () => reviewAction(() => review.retain()),
      inspectVerification: () => reviewAction(() => review.inspectVerification()),
      verify: () => reviewAction(() => review.verify()),
      /** Explicit read-only choice. The current editor, its pending save and the
       * global draft pointer remain intact, even when they belong to another review. */
      reviewSavedChoices() {
        return action(async (check, signal) => {
          clearFrozenReview();
          const durable = publication.durable.peek(),
            job = source.job.peek(),
            owner = authority.peek(),
            revision = review.editRevision.peek(),
            captured = generation;
          if (
            !durable ||
            !job ||
            !owner ||
            job.id !== durable.binding.sourceJournalId ||
            job.mailboxId !== durable.binding.mailboxId ||
            rootHash(job.root) !== durable.binding.sourceRootSha256
          )
            mismatch();
          const isCurrent = () =>
            !closed &&
            captured === generation &&
            !signal.aborted &&
            review.editRevision.peek() === revision &&
            publication.durable.peek()?.reference === durable.reference &&
            source.job.peek()?.id === job.id &&
            authority.peek()?.scope === owner.scope;
          const next = await readSourceMappingFrozenReview(
            liveApi,
            ports.drafts,
            {
              scope: owner.scope,
              binding: durable.binding,
              sourceItems: job.root.totalCount,
            },
            { signal, isCurrent, createCatalogIndex: createIndex, createStore: ports.createStore },
          );
          try {
            check();
            if (!isCurrent()) stopped();
            const page = await next.rulePage();
            check();
            if (!isCurrent()) stopped();
            frozen = next;
            frozenReview.value = {
              publicationReference: durable.reference,
              reference: next.reference,
              root: next.root,
              verification: next.verification,
              rows: page.rows.map(({ rule, catalog }) => ({
                rule,
                label: sourceMappingSelectorLabel(catalog),
              })),
              offset: page.offset,
              nextOffset: page.nextOffset,
            };
            return true;
          } catch (caught) {
            await next.dispose();
            throw caught;
          }
        });
      },
      frozenRulePage(offset = 0) {
        return action(async (check) => {
          const selected = frozen,
            previous = frozenReview.peek();
          if (!selected || !previous) mismatch();
          const page = await selected.rulePage(offset);
          check();
          if (frozen !== selected || frozenReview.peek() !== previous) stopped();
          frozenReview.value = {
            ...previous,
            rows: page.rows.map(({ rule, catalog }) => ({
              rule,
              label: sourceMappingSelectorLabel(catalog),
            })),
            offset: page.offset,
            nextOffset: page.nextOffset,
          };
          return true;
        });
      },
      useCurrentChoices() {
        if (busy.peek()) return false;
        clearFrozenReview();
        publication.approved.value = false;
        return true;
      },
      restore: () => reviewAction(() => publication.restore()),
      prepare: () => reviewAction(() => publication.prepare()),
      prepareSuccessor: () => reviewAction(() => publication.prepareSuccessor()),
      inspect: () => reviewAction(() => publication.inspect()),
      confirmReceipt: () => reviewAction(() => publication.confirmReceipt()),
      abandon: () => reviewAction(() => publication.abandon()),
      publish: () => reviewAction(() => publication.publish()),
      reportPage(next = false) {
        return action(async (check, signal) => {
          const binding = publication.durable.peek()?.binding;
          if (!binding) mismatch();
          const after = next ? report.peek()?.nextOrdinal : undefined;
          if (next && (after === undefined || after === null)) return false;
          const response = await liveApi.call(readMappedSourcePublication, {
            params: { publicationId: binding.publicationId },
            query: after === undefined || after === null ? {} : { after },
            signal,
            isCurrent: () =>
              !signal.aborted &&
              publication.durable.peek()?.binding.publicationId === binding.publicationId,
          });
          check();
          if (
            Object.entries(binding).some(
              ([key, value]) => response.binding[key as keyof typeof binding] !== value,
            ) ||
            response.publication.id !== binding.publicationId ||
            response.publication.mailboxId !== binding.mailboxId
          )
            mismatch();
          report.value = response;
          return true;
        });
      },
    };
  },
);
export type SourceMappingJourneyModel = InstanceType<typeof SourceMappingJourneyModel>;
