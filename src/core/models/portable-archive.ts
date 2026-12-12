import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import { createArchiveApi } from "../api/archive-rate-limit.ts";
import { listMailboxes, type Mailbox } from "../contracts/mail.ts";
import * as c from "../contracts/mail-transfer.ts";
import {
  listPortableV2Imports,
  readPortableV2Import,
  portableV2JournalPreview,
} from "../contracts/mail-import-v2.ts";
import { PORTABLE_V2_LIMITS, type ArchiveV2Root } from "../contracts/mail-archive-v2.ts";
import { indexArchiveSelection, type ArchiveFilePort } from "../archive-selection.ts";
import { ArchiveStoreError, type ArchiveStoreFactory } from "../archive-store.ts";
import { parseArchiveV2 } from "../portable-v2-reader.ts";
import { createPortableV2Export } from "../portable-v2-export.ts";
import { restorePortableV2Archive } from "../portable-v2-import.ts";
import { archiveSha256 } from "../archive-hash.ts";
import { encodeArchiveJson } from "../archive-json.ts";
import {
  encodePortableImportRecovery,
  readPortableImportRecovery,
  portableImportRoot,
  portableImportRequest,
  type PortableImportRecoveryStore,
} from "../portable-import-recovery.ts";
import type { z } from "zod";
type Intent = z.output<typeof c.importJobInput>;
type Report = z.output<typeof readPortableV2Import.response>;
type Job = z.output<typeof c.importJobSchema>;
type Plan = Awaited<ReturnType<typeof parseArchiveV2>>;
const identity = (root: ArchiveV2Root) =>
  archiveSha256(encodeArchiveJson(root, PORTABLE_V2_LIMITS.rootBytes));
function refused(message: string): never {
  throw new ApiError(409, "portable_review_required", message);
}
export const portableArchiveOperations = {
  export: createPortableV2Export,
  restore: restorePortableV2Archive,
  async prepare(
    files: ArchiveFilePort,
    options: {
      store: ArchiveStoreFactory;
      signal: AbortSignal;
      progress: (message: string) => void;
    },
  ) {
    const selection = await indexArchiveSelection(files, {
      ...options,
      progress: (count) => options.progress(`Indexing archive file ${count} of ${files.length}…`),
    });
    try {
      const plan = await parseArchiveV2(selection, {
        ...options,
        progress: (messages, volumes) =>
          options.progress(`Verified ${messages} messages across ${volumes} volumes…`),
      });
      return {
        plan,
        async dispose() {
          await Promise.all([plan.dispose(), selection.dispose()]);
        },
      };
    } catch (error) {
      await selection.dispose();
      throw error;
    }
  },
};
export const PortableArchiveModel = createModel(
  (
    api: ApiClient,
    context: ReadonlySignal<string | null>,
    scope: ReadonlySignal<string | null>,
    store: ArchiveStoreFactory,
    recovery: PortableImportRecoveryStore,
    newId: () => string,
    now: () => string,
    operations: typeof portableArchiveOperations = portableArchiveOperations,
  ) => {
    const mode = signal<"export" | "restore">("export"),
      mailboxes = signal<Mailbox[]>([]),
      mailboxId = signal(""),
      name = signal("Portable mailbox restore"),
      busy = signal(false),
      error = signal<string | null>(null),
      recoveryError = signal<string | null>(null),
      progress = signal(""),
      notice = signal("");
    const exportStarted = signal(false),
      volume = signal<{
        index: number;
        filename: string;
        size: number;
        finalVolume: boolean;
      } | null>(null),
      offered = signal(false),
      saved = signal(false),
      complete = signal<ArchiveV2Root | null>(null);
    const root = signal<ArchiveV2Root | null>(null),
      preview = signal<Awaited<ReturnType<Plan["page"]>> | null>(null),
      approved = signal(false),
      intent = signal<Intent | null>(null),
      pending = signal(false),
      recoveryReady = signal(false),
      needsRefresh = signal(false),
      report = signal<Report | null>(null),
      journals = signal<z.output<typeof portableV2JournalPreview>[]>([]),
      nextJournal = signal<string | null>(null);
    let closed = false,
      generation = 0,
      controller = new AbortController(),
      exporter: Awaited<ReturnType<typeof operations.export>> | null = null,
      retained: Awaited<ReturnType<typeof operations.prepare>> | null = null,
      bytes: Uint8Array | null = null,
      finalBytes: Uint8Array | null = null,
      transientProgress: string | null = null;
    const current = (version: number) =>
      !closed && version === generation && !!context.peek() && !controller.signal.aborted;
    function clear() {
      generation++;
      controller.abort();
      if (!closed) controller = new AbortController();
      const oldExport = exporter,
        oldPlan = retained;
      exporter = null;
      retained = null;
      bytes = null;
      finalBytes = null;
      void Promise.allSettled([
        Promise.resolve().then(() => oldExport?.dispose()),
        Promise.resolve().then(() => oldPlan?.dispose()),
      ]);
      busy.value = false;
      exportStarted.value = false;
      volume.value = null;
      offered.value = false;
      saved.value = false;
      complete.value = null;
      root.value = null;
      preview.value = null;
      approved.value = false;
      report.value = null;
      progress.value = "";
      transientProgress = null;
      error.value = null;
    }
    function loadReference() {
      recoveryError.value = null;
      const existing = intent.peek(),
        wasPending = pending.peek(),
        wasRefresh = needsRefresh.peek();
      recoveryReady.value = false;
      const key = scope.peek();
      if (closed || !key || !context.peek()) return;
      try {
        const raw = recovery.read(key);
        const request = raw === null ? null : readPortableImportRecovery(raw, key);
        if (
          request &&
          existing &&
          encodePortableImportRecovery(key, request) !== encodePortableImportRecovery(key, existing)
        )
          throw new Error("Retained restore identity differs.");
        const retainedRequest = request ?? existing;
        intent.value = retainedRequest;
        pending.value = !!request || wasPending;
        needsRefresh.value = !!request || wasPending || wasRefresh;
        recoveryReady.value = true;
        if (retainedRequest) {
          mailboxId.value = retainedRequest.mailboxId;
          name.value = retainedRequest.name;
        }
      } catch {
        recoveryError.value =
          "Saved restore recovery could not be read. Existing records were kept. Restore private tab storage before another restore.";
      }
    }
    function saveReference(request: Intent) {
      const key = scope.peek();
      if (!key || !recoveryReady.peek())
        refused("Restore private recovery storage before starting a restore.");
      pending.value = true;
      try {
        const raw = recovery.read(key),
          encoded = encodePortableImportRecovery(key, request);
        if (
          raw !== null &&
          encodePortableImportRecovery(key, readPortableImportRecovery(raw, key)) !== encoded
        )
          throw new Error("Existing identity differs.");
        recovery.write(key, encoded);
        if (recovery.read(key) !== encoded) throw new Error("Reference was not retained.");
        pending.value = true;
        recoveryError.value = null;
      } catch {
        refused(
          "Restore recovery could not be saved. No new transfer started. Restore storage and retry this same journal.",
        );
      }
    }
    function checkReceipt(receipt: Job, request: Intent) {
      const input = c.importJobInput.parse(receipt);
      if (JSON.stringify(input) !== JSON.stringify(request))
        refused(
          "The journal does not match this restore. Keep its identity and refresh before continuing.",
        );
      portableImportRoot(input);
    }
    function confirm(receipt: Job, request: Intent) {
      checkReceipt(receipt, request);
      const key = scope.peek();
      if (!key) refused("Restore context changed.");
      try {
        const raw = recovery.read(key);
        if (raw !== null) {
          if (
            encodePortableImportRecovery(key, readPortableImportRecovery(raw, key)) !==
            encodePortableImportRecovery(key, request)
          )
            throw new Error("Different identity.");
          recovery.remove(key);
          if (recovery.read(key) !== null) throw new Error("Reference removal was not retained.");
        }
        pending.value = false;
        recoveryReady.value = true;
        recoveryError.value = null;
      } catch {
        refused(
          "The journal is confirmed, but its recovery reference could not be retired. Restore storage and refresh this same journal.",
        );
      }
    }
    async function action<T>(work: (version: number, signal: AbortSignal) => Promise<T>) {
      if (closed || !context.peek() || busy.peek()) return null;
      const version = generation,
        signal = controller.signal;
      busy.value = true;
      error.value = null;
      try {
        const result = await work(version, signal);
        return current(version) ? result : null;
      } catch (caught) {
        if (current(version))
          error.value =
            caught instanceof ArchiveStoreError
              ? "Private archive storage is unavailable or full. Keep the archive and retry after restoring storage."
              : errorMessage(caught);
        return null;
      } finally {
        if (current(version)) {
          busy.value = false;
          if (transientProgress !== null && progress.peek() === transientProgress)
            progress.value = "";
          transientProgress = null;
        }
      }
    }
    const readingApi = createArchiveApi(api, {
      progress: (message) => {
        transientProgress = message;
        progress.value = message;
      },
    });
    async function load(cursor?: string) {
      return action(async (version, signal) => {
        const boxes = await readingApi.call(listMailboxes, { signal });
        if (!current(version)) return false;
        mailboxes.value = boxes.mailboxes;
        if (!intent.peek() && !boxes.mailboxes.some((box) => box.id === mailboxId.peek()))
          mailboxId.value = boxes.mailboxes[0]?.id ?? "";
        const page = await readingApi.call(listPortableV2Imports, { query: { cursor }, signal });
        if (!current(version)) return false;
        journals.value = page.jobs;
        nextJournal.value = page.nextCursor;
        return true;
      });
    }
    effect(() => {
      const key = context.value,
        privateScope = scope.value;
      clear();
      mailboxes.value = [];
      mailboxId.value = "";
      journals.value = [];
      nextJournal.value = null;
      intent.value = null;
      needsRefresh.value = false;
      notice.value = "";
      recoveryReady.value = false;
      if (key && privateScope) {
        loadReference();
        void load();
      }
      return () => {
        clear();
      };
    });
    effect(() => {
      void mailboxId.value;
      void name.value;
      approved.value = false;
    });
    effect(() => () => {
      closed = true;
      clear();
      mailboxes.value = [];
      journals.value = [];
      intent.value = null;
      pending.value = false;
      recoveryReady.value = false;
    });
    const matches = () =>
      !!root.peek() &&
      (!intent.peek() || identity(root.peek()!) === identity(portableImportRoot(intent.peek()!)));
    const canRestore = computed(
      () =>
        !!context.value &&
        mode.value === "restore" &&
        !!mailboxId.value &&
        !!name.value.trim() &&
        !!root.value &&
        !!preview.value &&
        approved.value &&
        !busy.value &&
        !needsRefresh.value &&
        recoveryReady.value &&
        report.value?.job.state !== "complete" &&
        (!intent.value ||
          (intent.value.mailboxId === mailboxId.value &&
            intent.value.name === name.value.trim() &&
            identity(root.value) === identity(portableImportRoot(intent.value)))),
    );
    const canNext = computed(() => !busy.value && !!volume.value && offered.value && saved.value);
    async function prepareVolume(version: number) {
      const result = await exporter!.nextVolume();
      if (!current(version)) return false;
      bytes = result?.bytes ?? null;
      offered.value = false;
      saved.value = false;
      volume.value = result
        ? {
            index: result.index,
            filename: result.filename,
            size: result.bytes.length,
            finalVolume: result.finalVolume,
          }
        : null;
      if (!result) {
        const final = await exporter!.finalManifest();
        if (!current(version)) return false;
        finalBytes = final.bytes;
        complete.value = final.root;
        progress.value = `Archive verified: ${final.root.totalCount} messages across ${final.root.volumeCount} volumes. Download the final manifest.`;
      } else progress.value = `Volume ${result.index} is ready. Save it before continuing.`;
      return true;
    }
    return {
      mode,
      mailboxes,
      mailboxId,
      name,
      busy,
      error,
      recoveryError,
      progress,
      notice,
      exportStarted,
      volume,
      offered,
      saved,
      complete,
      root,
      preview,
      approved,
      intent,
      pending,
      recoveryReady,
      needsRefresh,
      report,
      journals,
      nextJournal,
      canRestore,
      canNext,
      load,
      stop() {
        clear();
        needsRefresh.value = !!intent.peek();
        notice.value = needsRefresh.peek()
          ? "Local files and unfinished export state cleared. A server restore may finish; its journal is retained. Refresh this journal before resuming."
          : "Local files and unfinished export state cleared.";
      },
      switchMode(next: "export" | "restore") {
        if (busy.peek() || (exportStarted.peek() && !complete.peek())) return false;
        clear();
        mode.value = next;
        needsRefresh.value = false;
        loadReference();
        notice.value = "";
        void load();
        return true;
      },
      newRestore() {
        if (busy.peek() || pending.peek() || !recoveryReady.peek()) return false;
        clear();
        intent.value = null;
        needsRefresh.value = false;
        notice.value = "Select and review a complete archive for a new restore.";
        return true;
      },
      reloadRecovery() {
        if (busy.peek()) return;
        loadReference();
      },
      async startExport() {
        if (mode.peek() !== "export" || exportStarted.peek() || !mailboxId.peek()) return false;
        return action(async (version, signal) => {
          exportStarted.value = true;
          const result = await operations.export(
            createArchiveApi(api, {
              signal,
              progress: (message) => {
                if (current(version)) {
                  transientProgress = message;
                  progress.value = message;
                }
              },
            }),
            {
              mailboxId: mailboxId.peek(),
              exportId: newId(),
              createdAt: now(),
              store,
              signal,
              progress: (message) => {
                if (current(version)) {
                  transientProgress = message;
                  progress.value = message;
                }
              },
            },
          );
          if (!current(version)) {
            await result.dispose();
            return false;
          }
          exporter = result;
          return prepareVolume(version);
        });
      },
      downloadVolume() {
        if (!context.peek() || busy.peek() || !volume.peek() || !bytes) return null;
        offered.value = true;
        return { filename: volume.peek()!.filename, bytes: new Uint8Array(bytes) };
      },
      downloadManifest() {
        return context.peek() && complete.peek() && finalBytes
          ? { filename: "manifest.json", bytes: new Uint8Array(finalBytes) }
          : null;
      },
      async nextVolume() {
        if (!canNext.peek()) return false;
        return action(async (version) => {
          bytes = null;
          volume.value = null;
          return prepareVolume(version);
        });
      },
      async inspect(files: ArchiveFilePort) {
        if (mode.peek() !== "restore") return false;
        return action(async (version, signal) => {
          const old = retained;
          retained = null;
          root.value = null;
          preview.value = null;
          approved.value = false;
          await old?.dispose();
          const result = await operations.prepare(files, {
            store,
            signal,
            progress: (message) => {
              if (current(version)) {
                transientProgress = message;
                progress.value = message;
              }
            },
          });
          try {
            if (!current(version)) {
              await result.dispose();
              return false;
            }
            if (
              intent.peek() &&
              identity(result.plan.root) !== identity(portableImportRoot(intent.peek()!))
            )
              refused(
                "This archive differs from the retained journal. Reselect its original manifest and every volume.",
              );
            const page = await result.plan.page(undefined, 20);
            if (!current(version)) {
              await result.dispose();
              return false;
            }
            retained = result;
            root.value = result.plan.root;
            preview.value = page;
            progress.value =
              "Complete archive verified locally. Review the destination and restore settings.";
            return true;
          } catch (caught) {
            await result.dispose();
            throw caught;
          }
        });
      },
      async previewPage(next = false) {
        if (!retained) return false;
        const selected = retained,
          cursor = next ? (preview.peek()?.nextCursor ?? undefined) : undefined;
        if (next && !cursor) return false;
        return action(async (version) => {
          const page = await selected.plan.page(cursor, 20);
          if (current(version) && selected === retained) preview.value = page;
          return true;
        });
      },
      async details(ordinal: number) {
        if (!retained) return null;
        const selected = retained;
        return action(async (version) => {
          const details = await selected.plan.descriptor(ordinal);
          if (!current(version) || selected !== retained) return null;
          const data = new TextEncoder().encode(JSON.stringify(details, null, 2));
          if (data.length > PORTABLE_V2_LIMITS.objectBytes)
            refused("The details download exceeds its bound. Keep the complete original archive.");
          return { filename: `message-${ordinal + 1}.json`, bytes: data };
        });
      },
      async sourceText(ordinal: number) {
        if (!retained) return null;
        const selected = retained;
        return action(async (version) => {
          const declaration = await selected.plan.object(ordinal, "source-metadata");
          if (!current(version) || selected !== retained) return null;
          if (declaration.size > PORTABLE_V2_LIMITS.sourceMetadataBytes)
            refused("Source text exceeds its bound.");
          const data = new Uint8Array(declaration.size);
          let offset = 0;
          for await (const chunk of selected.plan.objectBytes(ordinal, "source-metadata")) {
            if (!current(version) || selected !== retained) return null;
            if (offset + chunk.length > data.length) refused("Source text changed.");
            data.set(chunk, offset);
            offset += chunk.length;
          }
          if (offset !== data.length || archiveSha256(data) !== declaration.sha256)
            refused("Source text changed.");
          return { filename: `source-${ordinal + 1}.utf16le`, bytes: data };
        });
      },
      async refresh() {
        const request = intent.peek();
        if (!request) return false;
        return action(async (version, signal) => {
          let result: Report;
          try {
            result = await readingApi.call(readPortableV2Import, {
              params: { id: request.id },
              query: {},
              signal,
            });
          } catch (caught) {
            if (
              current(version) &&
              pending.peek() &&
              caught instanceof ApiError &&
              caught.status === 404
            ) {
              needsRefresh.value = false;
              notice.value =
                "Journal creation is not confirmed. Reselect, review and retry the same restore identity.";
              return true;
            }
            throw caught;
          }
          if (!current(version)) return false;
          confirm(result.job, request);
          report.value = result;
          needsRefresh.value = false;
          notice.value =
            "Journal refreshed through reads. Reselect and review the same archive to resume.";
          return true;
        });
      },
      async open(id: string) {
        if (pending.peek()) {
          if (intent.peek()?.id === id) return this.refresh();
          error.value = "Refresh the retained restore before opening another journal.";
          return false;
        }
        if (busy.peek()) return false;
        clear();
        return action(async (version, signal) => {
          const result = await readingApi.call(readPortableV2Import, {
            params: { id },
            query: {},
            signal,
          });
          if (!current(version)) return false;
          portableImportRoot(result.job);
          intent.value = c.importJobInput.parse(result.job);
          mailboxId.value = result.job.mailboxId;
          name.value = result.job.name;
          report.value = result;
          needsRefresh.value = false;
          notice.value =
            "Journal opened through reads. Reselect and review the same archive to resume.";
          return true;
        });
      },
      async reportPage(next = false) {
        const request = intent.peek(),
          cursor = next ? (report.peek()?.nextCursor ?? undefined) : undefined;
        if (!request || (next && !cursor)) return false;
        return action(async (version, signal) => {
          const result = await readingApi.call(readPortableV2Import, {
            params: { id: request.id },
            query: { cursor },
            signal,
          });
          if (!current(version)) return false;
          checkReceipt(result.job, request);
          report.value = result;
          return true;
        });
      },
      async restore() {
        if (!canRestore.peek() || !retained || !matches()) return false;
        const selected = retained;
        return action(async (version, signal) => {
          if (identity(selected.plan.root) !== identity(root.peek()!))
            refused("The reviewed archive changed. Reselect and verify it again.");
          const request =
            intent.peek() ??
            portableImportRequest(selected.plan.root, newId(), mailboxId.peek(), name.peek());
          intent.value = request;
          approved.value = false;
          needsRefresh.value = true;
          saveReference(request);
          try {
            const result = await operations.restore(
              createArchiveApi(api, {
                signal,
                progress: (message) => {
                  if (current(version)) {
                    transientProgress = message;
                    progress.value = message;
                  }
                },
              }),
              {
                plan: selected.plan,
                mailboxId: request.mailboxId,
                jobId: request.id,
                name: request.name,
                signal,
                progress: (message) => {
                  if (current(version)) {
                    transientProgress = message;
                    progress.value = message;
                  }
                },
              },
            );
            if (!current(version)) return false;
            confirm(result.job, request);
            const resultReport = await readingApi.call(readPortableV2Import, {
              params: { id: request.id },
              query: {},
              signal,
            });
            if (!current(version)) return false;
            checkReceipt(resultReport.job, request);
            report.value = resultReport;
            if (
              !resultReport.reconciled ||
              resultReport.job.state !== "complete" ||
              (resultReport.counts.imported ?? 0) + (resultReport.counts.duplicate ?? 0) !==
                request.expectedCount ||
              ["pending", "failed", "rejected", "unavailable"].some(
                (state) => (resultReport.counts[state] ?? 0) !== 0,
              )
            ) {
              error.value =
                "The restore is not fully reconciled. Review this journal before continuing.";
              notice.value =
                "Restore finished with outcomes that need review. Refresh this same journal before resuming.";
              return false;
            }
            needsRefresh.value = false;
            progress.value = "Restore accounting complete.";
            notice.value =
              "Restore completed. Review all outcomes before relying on the restored mailbox.";
            // The finished journal joins the list; a failed list read leaves Refresh.
            await readingApi
              .call(listPortableV2Imports, { query: {}, signal })
              .then((page) => {
                if (!current(version)) return;
                journals.value = page.jobs;
                nextJournal.value = page.nextCursor;
              })
              .catch(() => undefined);
            return true;
          } catch (caught) {
            if (current(version))
              notice.value =
                "Restore interrupted. Refresh this same journal before reselecting, reviewing and explicitly resuming.";
            throw caught;
          }
        });
      },
    };
  },
);
export type PortableArchiveModel = InstanceType<typeof PortableArchiveModel>;
