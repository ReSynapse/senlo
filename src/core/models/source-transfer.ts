import {
  ArchivePreparationCleanupError,
  disposeArchivePreparation,
  failArchivePreparation,
} from "../archive-preparation-cleanup.ts";
import {
  batch,
  computed,
  createModel,
  effect,
  signal,
  type ReadonlySignal,
} from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient, type CallArgs } from "../api/client.ts";
import type { Endpoint } from "../api/endpoint.ts";
import {
  SOURCE_FOLDER_GROUPS,
  sourceFolderMapping,
  sourceFolderMappingHash,
  type SourceFolderMapping,
} from "../source-folder-mapping.ts";
import type { SourceFolder } from "../contracts/mail.ts";
import { createArchiveApi } from "../api/archive-rate-limit.ts";
import { listMailboxes, type Mailbox } from "../contracts/mail.ts";
import * as c from "../contracts/mail-source-import.ts";
import * as publication from "../contracts/mail-source-publication.ts";
import { indexArchiveSelection, type ArchiveFilePort } from "../archive-selection.ts";
import { ArchiveStoreError, type ArchiveStoreFactory } from "../archive-store.ts";
import { planSourceArchive, type SourceArchivePlan } from "../mail-source-plan.ts";
import { stageSourceEvidence } from "../source-evidence-import.ts";
import { stageSourceItems } from "../source-item-import.ts";
import { publishSourcePlan } from "../source-publication-import.ts";
import { parseSourceEvidence } from "../source-evidence-reader.ts";
import { archiveSha256 } from "../archive-hash.ts";
import { encodeArchiveMetadata } from "../archive-metadata.ts";
import {
  encodeSourceImportRecovery,
  readSourceImportRecovery,
  type SourceImportRecoveryStore,
} from "../source-import-recovery.ts";
import type { z } from "zod";

export interface SourceTransferPlanOptions {
  signal?: AbortSignal;
  isCurrent?(): boolean;
}
export interface SourceTransferLegacyGuard {
  /** A client that exposes custom mapping must refuse legacy execution while
   * this exact source has a durable mapped request, including unknown outcomes. */
  beforeLegacyPublish?(
    sourceId: string,
    options: { signal: AbortSignal; isCurrent(): boolean },
  ): Promise<void>;
}
export interface SourceTransferPlanLease {
  /** Opaque selected-file generation, independent of journal/publication UUIDs. */
  readonly planKey: string;
  /** Borrowed reads work only during this callback. The model owns disposal. */
  readonly plan: SourceArchivePlan;
  /** Each call is fenced again after asynchronous native credential lookup. */
  readonly api: ApiClient;
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  /** Completed catalog queries use this longer selection lifetime. Build every
   * catalog step inside this callback; it may not retain borrowed plan reads. */
  readonly selectionSignal: AbortSignal;
  isSelected(): boolean;
  /** Register selection-owned scratch cleanup before returning. Cleanup is
   * awaited before the underlying selected plan is disposed. */
  onRelease(dispose: () => Promise<void>): void;
}
let nextPlanOwner = 0;

type Job = z.output<typeof c.sourceImportJob>;
type Intent = z.output<typeof c.sourceImportInput>;
type Preview = Awaited<ReturnType<SourceArchivePlan["page"]>>;
type UnknownFiles = Awaited<ReturnType<SourceArchivePlan["unrecognized"]>>;
type Report = z.output<typeof publication.readSourcePublication.response>;
const identity = (value: unknown) => archiveSha256(encodeArchiveMetadata(value, 16384));
const intentOf = ({ id, mailboxId, name, format, root, folderMapping }: Job): Intent => ({
  id,
  mailboxId,
  name,
  format,
  root,
  ...(folderMapping ? { folderMapping } : {}),
});
function preparationCurrent(options: Parameters<typeof planSourceArchive>[1]) {
  if (options.signal?.aborted || options.isCurrent?.() === false)
    throw Object.assign(new Error("Source preparation stopped."), { name: "AbortError" });
}
export const sourceTransferOperations = {
  async prepareEvidence(files: ArchiveFilePort, options: Parameters<typeof planSourceArchive>[1]) {
    preparationCurrent(options);
    const archive = await indexArchiveSelection(files, {
      store: options.store,
      signal: options.signal,
      progress: (count) =>
        options.progress?.(`Indexing source archive file ${count} of ${files.length}…`),
    });
    let evidence: Awaited<ReturnType<typeof parseSourceEvidence>> | undefined,
      originals: Awaited<ReturnType<typeof indexArchiveSelection>> | undefined,
      plan: SourceArchivePlan | undefined,
      disposing: Promise<void> | undefined;
    function dispose() {
      if (disposing) return disposing;
      disposing = (async () => {
        const results = await Promise.allSettled([
          plan?.dispose(),
          originals?.dispose(),
          evidence?.dispose(),
          archive.dispose(),
        ]);
        const failed = results.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
      })();
      return disposing;
    }
    try {
      preparationCurrent(options);
      evidence = await parseSourceEvidence(archive, {
        store: options.store,
        signal: options.signal,
        progress: (files, volumes) =>
          options.progress?.(`Verified ${files} original files across ${volumes} volumes…`),
      });
      preparationCurrent(options);
      const source = evidence.root.source.root;
      originals = await indexArchiveSelection(evidence.files, {
        store: options.store,
        signal: options.signal,
      });
      plan = await planSourceArchive(originals, {
        ...options,
        source: source.source,
        mboxDialect: source.mboxDialect ?? "mboxrd",
      });
      preparationCurrent(options);
      return { plan, dispose };
    } catch (error) {
      return failArchivePreparation(error, [dispose]);
    }
  },
  async prepare(files: ArchiveFilePort, options: Parameters<typeof planSourceArchive>[1]) {
    preparationCurrent(options);
    const selection = await indexArchiveSelection(files, {
      store: options.store,
      signal: options.signal,
      progress: (count) => options.progress?.(`Indexing source file ${count} of ${files.length}…`),
    });
    let plan: SourceArchivePlan | undefined;
    try {
      preparationCurrent(options);
      plan = await planSourceArchive(selection, options);
      preparationCurrent(options);
      const selected = plan;
      return {
        plan: selected,
        dispose: () =>
          disposeArchivePreparation([() => selected.dispose(), () => selection.dispose()]),
      };
    } catch (error) {
      return failArchivePreparation(error, [
        async () => {
          await plan?.dispose();
        },
        () => selection.dispose(),
      ]);
    }
  },
  retain: stageSourceEvidence,
  items: stageSourceItems,
  publish: publishSourcePlan,
};

/** One bounded page per view. Source handles belong to one cancellable review;
 * a server journal survives local stop, navigation and source reselection. */
export const SourceTransferModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<string | null>,
    store: ArchiveStoreFactory,
    newId: () => string,
    recovery: { store: SourceImportRecoveryStore; key: ReadonlySignal<string | null> },
    operations: typeof sourceTransferOperations = sourceTransferOperations,
    legacy: SourceTransferLegacyGuard = {},
  ) => {
    const source = signal<"proton" | "eml" | "mbox">("proton"),
      mboxDialect = signal<"mboxrd" | "mboxo">("mboxrd"),
      mailboxId = signal(""),
      name = signal("Mailbox migration"),
      folderMapping = signal<SourceFolderMapping | undefined>(undefined),
      mailboxes = signal<Mailbox[]>([]),
      journals = signal<Job[]>([]),
      nextJournal = signal<string | null>(null),
      intent = signal<Intent | null>(null),
      job = signal<Job | null>(null),
      summary = signal<c.SourceImportRoot | null>(null),
      preview = signal<Preview | null>(null),
      unknownFiles = signal<UnknownFiles | null>(null),
      report = signal<Report | null>(null),
      approved = signal(false),
      originalsApproved = signal(false),
      selectedPlanKey = signal<string | null>(null),
      needsRefresh = signal(false),
      recoveryReady = signal(false),
      pendingRecovery = signal<Intent | null>(null),
      busy = signal(false),
      error = signal<string | null>(null),
      notice = signal(""),
      progress = signal(""),
      disposed = signal(false);
    let generation = 0,
      controller = new AbortController(),
      retained: Awaited<ReturnType<typeof sourceTransferOperations.prepare>> | null = null,
      readingProgress: string | null = null,
      active = false;
    const planOwner = ++nextPlanOwner;
    let selection = 0,
      selectionController = new AbortController(),
      cleanups = new Set<() => Promise<void>>(),
      releasing: Promise<void> = Promise.resolve(),
      releaseIdle = true;
    let preparing: { barrier: Promise<void>; finish(error?: unknown): void } | null = null,
      preparationFailure: ArchivePreparationCleanupError | null = null;
    function beginPreparation() {
      let resolve!: () => void, reject!: (error: unknown) => void;
      const barrier = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      void barrier.catch(() => undefined);
      const phase = {
        barrier,
        finish(error?: unknown) {
          // Latch before clearing ownership: action() observes the rejection
          // in a later microtask, after Stop/context replacement could run.
          latchPreparationFailure(error);
          if (preparing === phase) preparing = null;
          if (error instanceof ArchivePreparationCleanupError) reject(error);
          else resolve();
        },
      };
      preparing = phase;
      return phase;
    }
    function latchPreparationFailure(caught: unknown) {
      if (!(caught instanceof ArchivePreparationCleanupError) || preparationFailure) return;
      preparationFailure = caught;
      releaseIdle = false;
      const previous = releasing;
      releasing = Promise.allSettled([previous, caught.cleanupBarrier]).then(() => {
        throw caught;
      });
      void releasing.catch(() => undefined);
    }
    const current = (version: number) =>
      version === generation &&
      !!context.peek() &&
      !!recovery.key.peek() &&
      !controller.signal.aborted;
    const readingApi = createArchiveApi(api, {
      progress: (message) => {
        readingProgress = message;
        progress.value = message;
      },
    });
    function recoveryError(message: string): never {
      recoveryReady.value = false;
      throw new ApiError(409, "source_recovery_unavailable", message);
    }
    function saveReference(saved: Intent) {
      const key = recovery.key.peek();
      if (!key || !recoveryReady.peek())
        recoveryError(
          "Restore private import recovery storage before starting or resuming a transfer.",
        );
      try {
        const old = recovery.store.read(key),
          value = encodeSourceImportRecovery(key, saved);
        if (old !== null && identity(readSourceImportRecovery(old, key)) !== identity(saved))
          throw new Error("A different import reference is already retained.");
        pendingRecovery.value = saved;
        recovery.store.write(key, value);
        if (recovery.store.read(key) !== value) throw new Error("Recovery write was not retained.");
      } catch {
        recoveryError(
          "Import recovery could not be saved. No new transfer request was started. Restore storage and retry the same journal.",
        );
      }
    }
    function confirmReference(receipt: Job, saved: Intent) {
      if (identity(intentOf(receipt)) !== identity(saved))
        throw new ApiError(
          409,
          "source_review_changed",
          "This journal no longer matches the reviewed import.",
        );
      job.value = receipt;
      folderMapping.value = receipt.folderMapping;
      const key = recovery.key.peek();
      if (!key) return;
      try {
        const old = recovery.store.read(key);
        if (old !== null) {
          if (identity(readSourceImportRecovery(old, key)) !== identity(saved))
            throw new Error("A different import reference must be preserved.");
          recovery.store.remove(key, old);
          if (recovery.store.read(key) !== null)
            throw new Error("Recovery removal was not retained.");
        }
        pendingRecovery.value = null;
        recoveryReady.value = true;
      } catch {
        recoveryError(
          "The server journal is confirmed, but its local recovery reference could not be retired. Restore storage and refresh this same journal.",
        );
      }
    }
    function reloadRecovery() {
      const key = recovery.key.peek();
      if (!context.peek() || !key || busy.peek()) return false;
      approved.value = false;
      originalsApproved.value = false;
      try {
        const stored = recovery.store.read(key),
          saved = stored !== null ? readSourceImportRecovery(stored, key) : null;
        if (saved) {
          if (intent.peek() && identity(intent.peek()) !== identity(saved))
            throw new Error("Keep the current import identity until recovery is reviewed.");
          intent.value = saved;
          pendingRecovery.value = saved;
          source.value = saved.root.source;
          mboxDialect.value = saved.root.mboxDialect ?? "mboxrd";
          mailboxId.value = saved.mailboxId;
          name.value = saved.name;
          folderMapping.value = saved.folderMapping;
          needsRefresh.value = true;
          notice.value =
            "An unconfirmed import request was recovered locally. Refresh this same journal, then reselect and review the unchanged archive before resuming.";
        }
        recoveryReady.value = true;
        error.value = null;
        return true;
      } catch {
        recoveryReady.value = false;
        error.value =
          "Saved import recovery could not be read. Existing records have been kept. Restore private tab storage before starting another import.";
        return false;
      }
    }
    function release() {
      const old = retained,
        oldCleanups = cleanups,
        pending = preparing,
        previous = releasing;
      preparing = null;
      retained = null;
      cleanups = new Set();
      selectionController.abort();
      selectionController = new AbortController();
      selectedPlanKey.value = null;
      originalsApproved.value = false;
      summary.value = null;
      preview.value = null;
      unknownFiles.value = null;
      if (!old && oldCleanups.size === 0 && !pending) return releasing;
      const immediate = releaseIdle && oldCleanups.size === 0 && !pending;
      releaseIdle = false;
      let next: Promise<void>;
      if (immediate) {
        // With no dependent catalog or prior cleanup, Stop must invoke the plan
        // disposer now, so every owned private store is immediately fenced.
        try {
          next = old!.dispose();
        } catch (error) {
          next = Promise.reject(error);
        }
      } else {
        next = (async () => {
          const prior = await Promise.allSettled([previous, pending?.barrier]);
          const results = await Promise.allSettled(
            [...oldCleanups].map(async (dispose) => dispose()),
          );
          const disposed = await Promise.allSettled([old?.dispose()]);
          const failed = [...prior, ...results, ...disposed].find(
            (result) => result.status === "rejected",
          );
          if (failed?.status === "rejected") throw failed.reason;
        })();
      }
      releasing = next;
      void next.then(
        () => {
          if (releasing === next) releaseIdle = true;
        },
        () => {
          /* A failed release remains a barrier until this review closes. */
        },
      );
      return next;
    }
    function stop() {
      generation++;
      controller.abort();
      controller = new AbortController();
      active = false;
      readingProgress = null;
      busy.value = false;
      approved.value = false;
      originalsApproved.value = false;
      progress.value = "";
      needsRefresh.value = !!intent.peek();
      const stopped = generation;
      void release().catch(() => {
        if (stopped === generation)
          error.value =
            "Temporary archive storage could not be removed. Close this review before starting another.";
      });
      notice.value = intent.peek()
        ? "Stopped locally. The server may finish an in-flight request. Refresh the same journal, reselect the archive and review before resuming."
        : "Local archive review cleared.";
    }
    function matches() {
      const saved = intent.peek(),
        root = summary.peek();
      return (
        !!root &&
        (!saved ||
          (saved.mailboxId === mailboxId.peek() &&
            saved.name === name.peek().trim() &&
            identity(saved.root) === identity(root) &&
            sourceFolderMappingHash(saved.folderMapping) ===
              sourceFolderMappingHash(folderMapping.peek()))) &&
        root.source === source.peek() &&
        (root.source !== "mbox" || root.mboxDialect === mboxDialect.peek())
      );
    }
    const canRun = computed(() => {
      void summary.value;
      void intent.value;
      void source.value;
      void mboxDialect.value;
      void mailboxId.value;
      void name.value;
      void folderMapping.value;
      return (
        !!context.value &&
        recoveryReady.value &&
        !!mailboxId.value &&
        !!name.value.trim() &&
        approved.value &&
        !busy.value &&
        !needsRefresh.value &&
        !!preview.value &&
        !!unknownFiles.value &&
        report.value?.publication.state !== "complete" &&
        matches()
      );
    });
    const canRetainOriginals = computed(() => {
      void summary.value;
      void intent.value;
      void source.value;
      void mboxDialect.value;
      void mailboxId.value;
      void name.value;
      void folderMapping.value;
      return (
        !!context.value &&
        recoveryReady.value &&
        !!mailboxId.value &&
        !!name.value.trim() &&
        originalsApproved.value &&
        !busy.value &&
        !needsRefresh.value &&
        !!selectedPlanKey.value &&
        !!preview.value &&
        !!unknownFiles.value &&
        matches()
      );
    });
    async function withPlan<T>(
      expectedPlanKey: string,
      work: (lease: SourceTransferPlanLease) => Promise<T>,
      options: SourceTransferPlanOptions = {},
    ): Promise<T | null> {
      const selected = retained,
        selectionSignal = selectionController.signal,
        selectedCleanups = cleanups,
        owner = context.peek(),
        recoveryKey = recovery.key.peek();
      if (!selected || selectedPlanKey.peek() !== expectedPlanKey) return null;
      return action(async (version, parentSignal) => {
        active = true;
        const operation = new AbortController();
        let stopped = false;
        const abort = () => operation.abort();
        parentSignal.addEventListener("abort", abort, { once: true });
        options.signal?.addEventListener("abort", abort, { once: true });
        selectionSignal.addEventListener("abort", abort, { once: true });
        function isSelected() {
          return (
            current(version) &&
            context.peek() === owner &&
            recovery.key.peek() === recoveryKey &&
            retained === selected &&
            selectedPlanKey.peek() === expectedPlanKey &&
            !selectionSignal.aborted
          );
        }
        function isCurrent() {
          if (!stopped) {
            try {
              stopped =
                operation.signal.aborted ||
                options.signal?.aborted === true ||
                !isSelected() ||
                options.isCurrent?.() === false;
            } catch {
              stopped = true;
            }
          }
          if (stopped) operation.abort();
          return !stopped;
        }
        function check() {
          if (!isCurrent())
            throw Object.assign(new Error("Selected source context changed."), {
              name: "AbortError",
            });
        }
        async function read<R>(read: () => Promise<R>) {
          check();
          const value = await read();
          check();
          return value;
        }
        const plan: SourceArchivePlan = {
          get summary() {
            if (!isSelected())
              throw Object.assign(new Error("Selected source is closed."), { name: "AbortError" });
            return selected.plan.summary;
          },
          page: (...args) => read(() => selected.plan.page(...args)),
          unrecognized: (...args) => read(() => selected.plan.unrecognized(...args)),
          sourceFiles: (...args) => read(() => selected.plan.sourceFiles(...args)),
          sourceFilePart: (...args) => read(() => selected.plan.sourceFilePart(...args)),
          sourceFileChunk: (...args) => read(() => selected.plan.sourceFileChunk(...args)),
          normalizedMetadata: (...args) => read(() => selected.plan.normalizedMetadata(...args)),
          attachmentChunk: (...args) => read(() => selected.plan.attachmentChunk(...args)),
          entry: (...args) => read(() => selected.plan.entry(...args)),
          metadata: (...args) => read(() => selected.plan.metadata(...args)),
          labelsMetadata: () => read(() => selected.plan.labelsMetadata()),
          mimeChunk: (...args) => read(() => selected.plan.mimeChunk(...args)),
          async dispose() {
            throw new Error("The source review owns the selected plan.");
          },
        };
        const guarded: ApiClient = {
          async call<E extends Endpoint>(
            endpoint: E,
            ...args: CallArgs<E>
          ): Promise<z.output<E["response"]>> {
            check();
            const input = args[0],
              prior = input?.isCurrent;
            const request = new AbortController(),
              abortRequest = () => request.abort();
            operation.signal.addEventListener("abort", abortRequest, { once: true });
            input?.signal?.addEventListener("abort", abortRequest, { once: true });
            let requestStopped = false;
            const requestCurrent = () => {
              if (!requestStopped) {
                try {
                  requestStopped =
                    input?.signal?.aborted === true || !isCurrent() || prior?.() === false;
                } catch {
                  requestStopped = true;
                }
              }
              if (requestStopped) request.abort();
              return !requestStopped;
            };
            try {
              return await api.call(
                endpoint,
                ...([
                  { ...input, signal: request.signal, isCurrent: requestCurrent },
                ] as typeof args),
              );
            } finally {
              operation.signal.removeEventListener("abort", abortRequest);
              input?.signal?.removeEventListener("abort", abortRequest);
              request.abort();
            }
          },
        };
        try {
          check();
          const value = await work({
            planKey: expectedPlanKey,
            plan,
            api: createArchiveApi(guarded, {
              signal: operation.signal,
              progress: (message) => {
                if (isCurrent()) progress.value = message;
              },
            }),
            signal: operation.signal,
            isCurrent,
            selectionSignal,
            isSelected,
            onRelease(dispose) {
              check();
              selectedCleanups.add(dispose);
            },
          });
          check();
          return value;
        } finally {
          stopped = true;
          operation.abort();
          parentSignal.removeEventListener("abort", abort);
          options.signal?.removeEventListener("abort", abort);
          selectionSignal.removeEventListener("abort", abort);
        }
      });
    }
    async function action<T>(work: (version: number, signal: AbortSignal) => Promise<T>) {
      if (!context.peek() || !recovery.key.peek() || busy.peek()) return null;
      const version = generation,
        signal = controller.signal;
      busy.value = true;
      error.value = null;
      try {
        const result = await work(version, signal);
        return current(version) ? result : null;
      } catch (caught) {
        latchPreparationFailure(caught);
        if (current(version))
          error.value =
            caught instanceof ArchivePreparationCleanupError
              ? caught.message
              : caught instanceof ArchiveStoreError
                ? caught.code === "quota"
                  ? "Local storage is full. Free space and reselect the archive; server progress stays retained."
                  : "Local review storage is unavailable. Clear the selected files and select the archive again."
                : errorMessage(caught);
        return null;
      } finally {
        if (current(version)) {
          busy.value = false;
          active = false;
          if (readingProgress !== null && progress.peek() === readingProgress) progress.value = "";
          readingProgress = null;
        }
      }
    }
    async function loadJournals(cursor?: string) {
      return action(async (version, signal) => {
        if (!mailboxes.peek().length) {
          const boxes = await readingApi.call(listMailboxes, { signal });
          if (!current(version)) return false;
          mailboxes.value = boxes.mailboxes;
          if (!intent.peek()) mailboxId.value = boxes.mailboxes[0]?.id ?? "";
        }
        return readJournals(version, signal, cursor);
      });
    }
    async function readJournals(version: number, signal: AbortSignal, cursor?: string) {
      const result = await readingApi.call(c.listSourceImports, { query: { cursor }, signal });
      if (!current(version)) return false;
      journals.value = result.jobs;
      nextJournal.value = result.nextCursor;
      return true;
    }
    async function readReport(id: string, signal: AbortSignal, after?: number) {
      try {
        return await readingApi.call(publication.readSourcePublication, {
          params: { id },
          query: { after },
          signal,
        });
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 404) return null;
        throw caught;
      }
    }
    async function refresh(originalsOnly = false) {
      const saved = intent.peek();
      if (!saved) return false;
      return action(async (version, signal) => {
        approved.value = false;
        originalsApproved.value = false;
        let result;
        try {
          result = await readingApi.call(c.readSourceImport, { params: { id: saved.id }, signal });
        } catch (caught) {
          if (
            caught instanceof ApiError &&
            caught.status === 404 &&
            !job.peek() &&
            current(version)
          ) {
            needsRefresh.value = false;
            notice.value =
              "Journal creation is not confirmed. Review and retry the same import identity; no new journal will be created.";
            return true;
          }
          throw caught;
        }
        const receipt = result.job;
        if (!current(version)) return false;
        confirmReference(receipt, saved);
        const page =
          !originalsOnly && receipt.items.state === "verified"
            ? await readReport(saved.id, signal)
            : null;
        if (!current(version)) return false;
        report.value = page;
        needsRefresh.value = false;
        notice.value =
          page?.publication.state === "complete"
            ? "Source accounting is complete. Review all rejected and unavailable items before considering migration complete."
            : "Progress refreshed. Reselect the unchanged archive if needed, review the mapping and explicitly resume.";
        return true;
      });
    }
    effect(() => {
      const key = context.value,
        recoveryKey = recovery.key.value;
      stop();
      intent.value = null;
      job.value = null;
      report.value = null;
      journals.value = [];
      nextJournal.value = null;
      mailboxes.value = [];
      needsRefresh.value = false;
      recoveryReady.value = false;
      pendingRecovery.value = null;
      error.value = null;
      notice.value = "";
      source.value = "proton";
      mboxDialect.value = "mboxrd";
      mailboxId.value = "";
      name.value = "Mailbox migration";
      folderMapping.value = undefined;
      if (key && recoveryKey) {
        reloadRecovery();
        void action(async (version, signal) => {
          const boxes = await readingApi.call(listMailboxes, { signal });
          if (!current(version)) return;
          mailboxes.value = boxes.mailboxes;
          if (!intent.peek()) mailboxId.value = boxes.mailboxes[0]?.id ?? "";
          const result = await readingApi.call(c.listSourceImports, { query: {}, signal });
          if (current(version)) {
            journals.value = result.jobs;
            nextJournal.value = result.nextCursor;
          }
        });
      }
      return () => {
        generation++;
        controller.abort();
        active = false;
        void release().catch(() => undefined);
      };
    });
    effect(() => {
      const kind = source.value,
        dialect = mboxDialect.value;
      void mailboxId.value;
      void name.value;
      approved.value = false;
      originalsApproved.value = false;
      if (
        active ||
        (summary.peek() &&
          (summary.peek()!.source !== kind ||
            (kind === "mbox" && summary.peek()!.mboxDialect !== dialect)))
      )
        stop();
    });
    effect(() => {
      void folderMapping.value;
      approved.value = false;
      originalsApproved.value = false;
    });
    const canEditFolderMapping = computed(
      () =>
        !disposed.value && !!context.value && recoveryReady.value && !busy.value && !intent.value,
    );
    effect(() => () => {
      disposed.value = true;
      folderMapping.value = undefined;
    });
    async function inspect(files: ArchiveFilePort, evidence: boolean) {
      if (!context.peek() || busy.peek()) return false;
      return action(async (version, signal) => {
        // Capture the whole schema-validated intent, not just its root: a peer
        // request can have the same files but a different UUID or destination.
        const owner = context.peek(),
          key = recovery.key.peek(),
          saved = intent.peek() === null ? null : c.sourceImportInput.parse(intent.peek()),
          expectedIdentity = saved === null ? null : identity(saved),
          parser = source.peek(),
          dialect = mboxDialect.peek();
        function inspectionCurrent() {
          if (!current(version) || context.peek() !== owner || recovery.key.peek() !== key)
            return false;
          try {
            const now = intent.peek();
            return (
              (now === null ? null : identity(c.sourceImportInput.parse(now))) === expectedIdentity
            );
          } catch {
            return false;
          }
        }
        active = true;
        approved.value = false;
        originalsApproved.value = false;
        notice.value = "";
        await release();
        if (!inspectionCurrent()) return false;
        const phase = beginPreparation();
        let prepared: Awaited<ReturnType<typeof sourceTransferOperations.prepare>> | undefined,
          preparationError: unknown;
        try {
          prepared = await (evidence ? operations.prepareEvidence : operations.prepare)(files, {
            source: parser,
            mboxDialect: dialect,
            store,
            signal,
            expectedRoot: saved?.root,
            isCurrent: inspectionCurrent,
            progress: (message) => {
              if (inspectionCurrent()) progress.value = message;
            },
          });
          if (!inspectionCurrent()) {
            await disposeArchivePreparation([() => prepared!.dispose()]);
            prepared = undefined;
            return false;
          }
          if (evidence) {
            // Archive provenance supplies parser kind/dialect, never recovery
            // identity. Only the captured scoped intent supplies expectedRoot.
            active = false;
            batch(() => {
              source.value = prepared!.plan.summary.source;
              mboxDialect.value = prepared!.plan.summary.mboxDialect ?? "mboxrd";
            });
            if (!inspectionCurrent()) {
              await disposeArchivePreparation([() => prepared!.dispose()]);
              prepared = undefined;
              return false;
            }
            active = true;
          }
          retained = prepared;
          // Resolve pre-return ownership before page/unknown reads can fail
          // into release(); that release must never await its own preparation.
          phase.finish();
        } catch (error) {
          try {
            if (prepared) await failArchivePreparation(error, [() => prepared!.dispose()]);
            throw error;
          } catch (failure) {
            preparationError = failure;
            throw failure;
          }
        } finally {
          phase.finish(preparationError);
        }
        const selected = prepared;
        selectedPlanKey.value = planOwner + ":" + ++selection;
        try {
          summary.value = c.sourceImportRoot.parse(selected.plan.summary);
          if (!inspectionCurrent() || !matches())
            throw new ApiError(
              409,
              "source_review_changed",
              "The selected archive does not match this journal. Reselect its original files; keep the same journal.",
            );
          const page = await selected.plan.page(undefined, 20);
          if (!inspectionCurrent()) {
            if (retained === selected) await release();
            return false;
          }
          const unknown = await selected.plan.unrecognized(undefined, 20);
          if (!inspectionCurrent()) {
            if (retained === selected) await release();
            return false;
          }
          preview.value = page;
          unknownFiles.value = unknown;
          progress.value =
            "Archive reviewed. No files or messages have been uploaded by this inspection.";
          return true;
        } catch (error) {
          if (retained === selected) await release();
          else await disposeArchivePreparation([() => selected.dispose()]);
          throw error;
        }
      });
    }
    async function openJournal(id: string, originalsOnly: boolean) {
      if (!context.peek() || busy.peek()) return false;
      if (pendingRecovery.peek()) {
        if (pendingRecovery.peek()!.id === id) return refresh(originalsOnly);
        error.value =
          "Refresh the unconfirmed import journal before opening another review; its recovery identity has been kept.";
        return false;
      }
      stop();
      intent.value = null;
      folderMapping.value = undefined;
      job.value = null;
      report.value = null;
      return action(async (version, signal) => {
        const { job: receipt } = await readingApi.call(c.readSourceImport, {
          params: { id },
          signal,
        });
        if (!current(version)) return false;
        source.value = receipt.root.source;
        mboxDialect.value = receipt.root.mboxDialect ?? "mboxrd";
        mailboxId.value = receipt.mailboxId;
        name.value = receipt.name;
        folderMapping.value = receipt.folderMapping;
        intent.value = intentOf(receipt);
        job.value = receipt;
        const page =
          !originalsOnly && receipt.items.state === "verified"
            ? await readReport(id, signal)
            : null;
        if (!current(version)) return false;
        report.value = page;
        needsRefresh.value = false;
        notice.value =
          "Journal opened. Reselect and review the unchanged archive to resume. Opening this report never writes mail.";
        return true;
      });
    }
    return {
      source,
      mboxDialect,
      mailboxId,
      name,
      folderMapping,
      canEditFolderMapping,
      setFolderMapping(
        originFolder: "inbox" | "sent" | "drafts",
        from: SourceFolder,
        to: SourceFolder,
      ) {
        if (!canEditFolderMapping.peek()) return false;
        try {
          const rules = (folderMapping.peek()?.rules ?? []).filter(
            (rule) => rule.originFolder !== originFolder || rule.from !== from,
          );
          // Validate identity requests too; an unsupported group cannot clear or add a rule.
          const group = SOURCE_FOLDER_GROUPS.find(
            (group) => group.originFolder === originFolder && group.from === from,
          );
          if (!group || !(group.targets as readonly string[]).includes(to))
            throw new Error("Choose a supported destination for this source folder group.");
          if (from !== to) rules.push({ originFolder, from, to });
          const mapping = sourceFolderMapping.parse({
            format: "senlo-source-folder-mapping-v1",
            rules,
          });
          folderMapping.value = mapping.rules.length ? mapping : undefined;
          approved.value = false;
          originalsApproved.value = false;
          error.value = null;
          return true;
        } catch {
          error.value = "Choose a supported destination for this source folder group.";
          return false;
        }
      },
      mailboxes,
      journals,
      nextJournal,
      intent,
      job,
      summary,
      preview,
      unknownFiles,
      report,
      approved,
      originalsApproved,
      selectedPlanKey,
      canRetainOriginals,
      withPlan,
      needsRefresh,
      recoveryReady,
      pendingRecovery,
      busy,
      error,
      notice,
      progress,
      canRun,
      stop,
      refresh: () => refresh(),
      refreshOriginals: () => refresh(true),
      loadJournals,
      reloadRecovery,
      newImport() {
        if (busy.peek() || !recoveryReady.peek() || pendingRecovery.peek()) return false;
        stop();
        intent.value = null;
        folderMapping.value = undefined;
        job.value = null;
        report.value = null;
        needsRefresh.value = false;
        error.value = null;
        return true;
      },
      open: (id: string) => openJournal(id, false),
      openOriginals: (id: string) => openJournal(id, true),
      inspect: (files: ArchiveFilePort) => inspect(files, false),
      inspectEvidence: (files: ArchiveFilePort) => inspect(files, true),
      async previewPage(next = false) {
        const selected = retained;
        if (!selected) return false;
        const cursor = next ? (preview.peek()?.nextCursor ?? undefined) : undefined;
        if (next && !cursor) return false;
        return action(async (version) => {
          const page = await selected.plan.page(cursor, 20);
          if (!current(version)) return false;
          preview.value = page;
          return true;
        });
      },
      async unknownPage(next = false) {
        const selected = retained;
        if (!selected) return false;
        const cursor = next ? (unknownFiles.peek()?.nextCursor ?? undefined) : undefined;
        if (next && !cursor) return false;
        return action(async (version) => {
          const page = await selected.plan.unrecognized(cursor, 20);
          if (!current(version)) return false;
          unknownFiles.value = page;
          return true;
        });
      },
      async reportPage(next = false) {
        const id = intent.peek()?.id;
        if (!id) return false;
        const after = next ? (report.peek()?.nextOrdinal ?? undefined) : undefined;
        if (next && after === undefined) return false;
        return action(async (version, signal) => {
          const page = await readReport(id, signal, after);
          if (!current(version)) return false;
          report.value = page;
          return true;
        });
      },
      async record(ordinal: number) {
        const selected = retained;
        if (!selected) return null;
        return action(async (version) => {
          const record = await selected.plan.entry(ordinal);
          return current(version) ? record : null;
        });
      },
      async retainOriginals() {
        if (!canRetainOriginals.peek()) return false;
        const key = selectedPlanKey.peek();
        if (!key) return false;
        return withPlan(key, async (lease) => {
          const saved =
            intent.peek() ??
            c.sourceImportInput.parse({
              id: newId(),
              mailboxId: mailboxId.peek(),
              name: name.peek().trim(),
              format: "senlo-source-import-v2",
              root: summary.peek(),
              ...(folderMapping.peek() ? { folderMapping: folderMapping.peek() } : {}),
            });
          intent.value = saved;
          originalsApproved.value = false;
          approved.value = false;
          needsRefresh.value = true;
          saveReference(saved);
          const progressUpdate = (message: string) => {
            if (lease.isCurrent()) progress.value = message;
          };
          try {
            const retainedJob = await operations.retain(lease.api, {
              plan: lease.plan,
              jobId: saved.id,
              mailboxId: saved.mailboxId,
              name: saved.name,
              folderMapping: saved.folderMapping,
              signal: lease.signal,
              progress: progressUpdate,
            });
            if (!lease.isCurrent()) return false;
            confirmReference(retainedJob.job, saved);
            await operations.items(lease.api, {
              plan: lease.plan,
              jobId: saved.id,
              signal: lease.signal,
              progress: progressUpdate,
            });
            if (!lease.isCurrent()) return false;
            const { job: verified } = await lease.api.call(c.readSourceImport, {
              params: { id: saved.id },
              signal: lease.signal,
            });
            if (!lease.isCurrent()) return false;
            if (
              identity(intentOf(verified)) !== identity(saved) ||
              verified.state !== "source_verified" ||
              verified.items.state !== "verified" ||
              verified.items.verifiedCount !== saved.root.totalCount ||
              verified.items.readyCount !== saved.root.readyCount ||
              verified.items.rejectedCount !== saved.root.rejectedCount
            )
              throw new ApiError(
                409,
                "source_review_incomplete",
                "Original source retention is not fully verified. Refresh this same journal before reviewing mappings.",
              );
            confirmReference(verified, saved);
            needsRefresh.value = false;
            progress.value = "Original source files and records retained.";
            notice.value =
              "Originals are verified. Review mappings before separately approving message publication.";
            return true;
          } catch (caught) {
            if (lease.isCurrent())
              notice.value =
                "Retention interrupted. Refresh the same journal before reviewing and explicitly resuming; confirmed work stays retained.";
            throw caught;
          }
        });
      },
      async run() {
        if (!canRun.peek() || !retained) return false;
        const selected = retained;
        return action(async (version, signal) => {
          active = true;
          const saved =
            intent.peek() ??
            c.sourceImportInput.parse({
              id: newId(),
              mailboxId: mailboxId.peek(),
              name: name.peek().trim(),
              format: "senlo-source-import-v2",
              root: summary.peek(),
              ...(folderMapping.peek() ? { folderMapping: folderMapping.peek() } : {}),
            });
          intent.value = saved;
          approved.value = false;
          originalsApproved.value = false;
          needsRefresh.value = true;
          saveReference(saved);
          const beforeLegacyPublish = legacy.beforeLegacyPublish;
          if (beforeLegacyPublish) {
            const owner = context.peek(),
              recoveryKey = recovery.key.peek();
            let stopped = false;
            const isCurrent = () => {
              stopped ||=
                !current(version) ||
                context.peek() !== owner ||
                recovery.key.peek() !== recoveryKey;
              return !stopped;
            };
            await beforeLegacyPublish(saved.id, { signal, isCurrent });
            if (!isCurrent()) return false;
          }
          const progressUpdate = (message: string) => {
            if (current(version)) progress.value = message;
          };
          const transferApi = createArchiveApi(api, { signal, progress: progressUpdate });
          try {
            const retainedJob = await operations.retain(transferApi, {
              plan: selected.plan,
              jobId: saved.id,
              mailboxId: saved.mailboxId,
              name: saved.name,
              folderMapping: saved.folderMapping,
              signal,
              progress: progressUpdate,
            });
            if (!current(version)) return false;
            confirmReference(retainedJob.job, saved);
            await operations.items(transferApi, {
              plan: selected.plan,
              jobId: saved.id,
              signal,
              progress: progressUpdate,
            });
            if (!current(version)) return false;
            await operations.publish(transferApi, {
              plan: selected.plan,
              jobId: saved.id,
              mailboxId: saved.mailboxId,
              folderMapping: saved.folderMapping,
              signal,
              progress: progressUpdate,
            });
            if (!current(version)) return false;
            const page = await readReport(saved.id, signal);
            if (!current(version)) return false;
            if (!page?.publication.reconciled)
              throw new ApiError(
                409,
                "source_review_incomplete",
                "Publication is not fully accounted for. Refresh the same journal before resuming.",
              );
            const { job: finished } = await readingApi.call(c.readSourceImport, {
              params: { id: saved.id },
              signal,
            });
            if (!current(version)) return false;
            confirmReference(finished, saved);
            report.value = page;
            needsRefresh.value = false;
            progress.value = "Source accounting complete.";
            notice.value = page.publication.rejectedCount
              ? "Messages imported. Rejected sources still require review; keep the original archive."
              : "All source items are accounted for as imported or duplicate.";
            // The finished journal joins the list; a failed list read leaves Refresh.
            await readJournals(version, signal).catch(() => false);
            return true;
          } catch (caught) {
            if (current(version))
              notice.value =
                "Transfer interrupted. Refresh the same journal before reviewing and explicitly resuming; confirmed work stays retained.";
            throw caught;
          }
        });
      },
    };
  },
);
export type SourceTransferModel = InstanceType<typeof SourceTransferModel>;
