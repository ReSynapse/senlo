import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import { createArchiveApi } from "../api/archive-rate-limit.ts";
import { listMailboxes, workspaceStorage, type Mailbox } from "../contracts/mail.ts";
import * as c from "../contracts/mail-transfer.ts";
import { uploadImportAttachment } from "../contracts/mail-import-files.ts";
import {
  planMailArchive,
  type ArchiveDigest,
  type ArchiveFile,
  type ArchivePlan,
  type ImportProvider,
} from "../mail-archive.ts";
import type { Inflate } from "../mail-containers.ts";
import type { z } from "zod";

type Job = z.output<typeof c.importJobSchema>;
type Report = z.output<typeof c.readMailImport.response>;
const encoder = new TextEncoder();
const MAX_REGISTRATION_BYTES = 900 * 1024;
function* entryPages(entries: ArchivePlan["entries"]) {
  const envelopeBytes = encoder.encode(JSON.stringify({ entries: [] })).length;
  let page: ArchivePlan["entries"] = [],
    bytes = envelopeBytes;
  for (const entry of entries) {
    const entryBytes = encoder.encode(JSON.stringify(entry.input)).length;
    if (envelopeBytes + entryBytes > MAX_REGISTRATION_BYTES)
      throw new ApiError(
        422,
        "registration_too_large",
        "A source item's registration exceeds the supported request size.",
      );
    if (page.length && (page.length === 50 || bytes + 1 + entryBytes > MAX_REGISTRATION_BYTES)) {
      yield page;
      page = [];
      bytes = envelopeBytes;
    }
    bytes += entryBytes + (page.length ? 1 : 0);
    page.push(entry);
  }
  if (page.length) yield page;
}
function registrationReceipt(page: ArchivePlan["entries"], entries: c.ImportEntry[]) {
  const expected = new Set(page.map((item) => item.input.sourceKey)),
    registered = new Map<string, c.ImportEntry>(),
    ids = new Set<string>();
  for (const entry of entries) {
    if (!expected.has(entry.sourceKey) || registered.has(entry.sourceKey) || ids.has(entry.id))
      throw new ApiError(
        502,
        "invalid_import_receipt",
        "The registration receipt does not match this source page. Refresh the import report before resuming.",
      );
    registered.set(entry.sourceKey, entry);
    ids.add(entry.id);
  }
  if (expected.size !== page.length || registered.size !== expected.size)
    throw new ApiError(
      502,
      "invalid_import_receipt",
      "The registration receipt does not match this source page. Refresh the import report before resuming.",
    );
  return registered;
}
function savedMboxDialect(metadata: string): "mboxrd" | "mboxo" {
  try {
    const value: unknown = JSON.parse(metadata);
    if (
      value &&
      typeof value === "object" &&
      "format" in value &&
      value.format === "senlo-import-plan" &&
      "version" in value &&
      value.version === 1 &&
      "mboxDialect" in value &&
      (value.mboxDialect === "mboxrd" || value.mboxDialect === "mboxo")
    )
      return value.mboxDialect;
  } catch {
    // Unknown historical declarations never acquire a guessed parser setting.
  }
  throw new ApiError(
    422,
    "unsupported_mbox_recovery",
    "This journal has no supported saved MBOX dialect. Keep the journal and original archive for review; do not guess a dialect.",
  );
}
/** "Where is your mail now?" Each choice presets the archive format. */
export type MailProvider = ImportProvider | "proton";
const providerPresets: Record<
  MailProvider,
  { source: ArchivePlan["source"]; dialect: "mboxrd" | "mboxo" } | null
> = {
  gmail: { source: "mbox", dialect: "mboxrd" },
  apple: { source: "mbox", dialect: "mboxo" },
  outlook: { source: "eml", dialect: "mboxrd" },
  proton: { source: "proton", dialect: "mboxrd" },
  other: null,
};
function savedProvider(metadata: string): ImportProvider | null {
  try {
    const value = JSON.parse(metadata) as { format?: unknown; provider?: unknown };
    if (
      value?.format === "senlo-import-plan" &&
      (["gmail", "outlook", "apple", "other"] as unknown[]).includes(value.provider)
    )
      return value.provider as ImportProvider;
  } catch {
    // Older journals have no provider; they keep their original interpretation.
  }
  return null;
}
export const MailTransferModel = createModel(
  (
    api: ApiClient,
    workspace: ReadonlySignal<string | null>,
    hash: ArchiveDigest,
    newId: () => string,
    inflate?: Inflate,
  ) => {
    const jobs = signal<Job[]>([]),
      mailboxes = signal<Mailbox[]>([]),
      nextCursor = signal<string | null>(null);
    const source = signal<ArchivePlan["source"]>("proton"),
      mboxDialect = signal<"mboxrd" | "mboxo">("mboxrd"),
      mailboxId = signal(""),
      name = signal("Mailbox migration");
    const provider = signal<MailProvider | null>(null),
      space = signal<{ usedBytes: number; quotaBytes: number } | null>(null);
    // A journal created before provider guidance replays its original mapping.
    let legacy = false;
    const plan = signal<ArchivePlan | null>(null),
      report = signal<Report | null>(null),
      pendingJobId = signal<string | null>(null),
      approved = signal(false);
    const busy = signal(false),
      needsReport = signal(false),
      loading = signal(false),
      error = signal<string | null>(null),
      notice = signal(""),
      progress = signal("");
    let generation = 0,
      reading = 0,
      controller = new AbortController();
    const archiveApi = createArchiveApi(api, {
      progress: (message) => {
        progress.value = message;
      },
    });
    const current = (version: number) => version === generation && !controller.signal.aborted;
    const canImport = computed(() =>
      Boolean(
        workspace.value &&
        plan.value &&
        mailboxId.value &&
        approved.value &&
        !busy.value &&
        !loading.value &&
        !needsReport.value &&
        report.value?.job.state !== "complete",
      ),
    );
    const readyCount = computed(
      () => plan.value?.entries.filter((entry) => !entry.issue).length ?? 0,
    );
    /** Bytes the ready, distinct messages add before parsing overhead. */
    const plannedBytes = computed(() => {
      const unique = new Map<string, number>();
      for (const entry of plan.value?.entries ?? [])
        if (!entry.issue) unique.set(entry.input.sha256, entry.input.size);
      let total = 0;
      for (const size of unique.values()) total += size;
      return total;
    });
    const folderCounts = computed(() => {
      const counts: Record<string, number> = {};
      for (const entry of plan.value?.entries ?? [])
        if (!entry.issue) counts[entry.input.folder] = (counts[entry.input.folder] ?? 0) + 1;
      return counts;
    });
    function planProvider(): ImportProvider | undefined {
      const chosen = provider.peek();
      if (legacy || !chosen || chosen === "proton") return undefined;
      return source.peek() === "eml" || source.peek() === "mbox" ? chosen : undefined;
    }
    function loadSpace(version: number) {
      return api
        .call(workspaceStorage, { signal: controller.signal })
        .then((result) => {
          if (current(version)) space.value = result;
        })
        .catch(() => {
          // Free space is a hint; the server still enforces the quota on every upload.
        });
    }
    function loadMailboxes(version: number) {
      return api
        .call(listMailboxes, { signal: controller.signal })
        .then((result) => {
          if (current(version)) {
            mailboxes.value = result.mailboxes;
            if (!mailboxId.peek()) mailboxId.value = result.mailboxes[0]?.id ?? "";
          }
        })
        .catch((caught) => {
          if (current(version)) error.value = errorMessage(caught);
        });
    }
    async function loadJobs(more = false) {
      if (!workspace.peek() || busy.peek() || loading.peek()) return false;
      const version = generation,
        read = ++reading;
      loading.value = true;
      error.value = null;
      if (!more && !mailboxes.peek().length) void loadMailboxes(version);
      try {
        const result = await archiveApi.call(c.listMailImports, {
          query: more && nextCursor.peek() ? { cursor: nextCursor.peek()! } : {},
          signal: controller.signal,
        });
        if (!current(version) || read !== reading) return false;
        jobs.value = more
          ? [
              ...jobs.peek(),
              ...result.jobs.filter((job) => !jobs.peek().some((old) => old.id === job.id)),
            ]
          : result.jobs;
        nextCursor.value = result.nextCursor;
        return true;
      } catch (caught) {
        if (current(version) && read === reading) error.value = errorMessage(caught);
        return false;
      } finally {
        if (current(version) && read === reading) loading.value = false;
      }
    }
    async function readReport(id: string, version = generation, all = false) {
      const accumulated: c.ImportEntry[] = [];
      let cursor: string | null = null,
        complete: Report | null = null;
      do {
        const result: Report = await archiveApi.call(c.readMailImport, {
          params: { id },
          query: cursor ? { cursor } : {},
          signal: controller.signal,
        });
        if (!current(version)) return null;
        accumulated.push(...result.entries);
        complete = { ...result, entries: [...accumulated] };
        cursor = result.nextCursor;
      } while (all && cursor);
      return complete;
    }
    effect(() => {
      const key = workspace.value;
      generation++;
      reading++;
      controller.abort();
      controller = new AbortController();
      jobs.value = [];
      mailboxes.value = [];
      nextCursor.value = null;
      plan.value = null;
      report.value = null;
      pendingJobId.value = null;
      approved.value = false;
      busy.value = false;
      needsReport.value = false;
      loading.value = false;
      error.value = null;
      notice.value = "";
      progress.value = "";
      source.value = "proton";
      mboxDialect.value = "mboxrd";
      provider.value = null;
      space.value = null;
      legacy = false;
      mailboxId.value = "";
      name.value = "Mailbox migration";
      if (key) void loadJobs();
      return () => {
        generation++;
        reading++;
        controller.abort();
      };
    });
    function clearPreview() {
      if (busy.peek()) return;
      plan.value = null;
      approved.value = false;
      report.value = null;
      pendingJobId.value = null;
      needsReport.value = false;
      progress.value = "";
      notice.value = "";
      error.value = null;
    }
    return {
      jobs,
      mailboxes,
      nextCursor,
      provider,
      space,
      plannedBytes,
      folderCounts,
      source,
      mboxDialect,
      mailboxId,
      name,
      plan,
      report,
      pendingJobId,
      approved,
      busy,
      loading,
      error,
      notice,
      progress,
      canImport,
      readyCount,
      loadJobs,
      /** Choosing where mail comes from presets the format; it never starts an import. */
      chooseProvider(next: MailProvider) {
        if (busy.peek() || pendingJobId.peek()) return false;
        clearPreview();
        legacy = false;
        provider.value = next;
        const preset = providerPresets[next];
        if (preset) {
          source.value = preset.source;
          mboxDialect.value = preset.dialect;
        } else if (source.peek() === "proton") source.value = "mbox";
        return true;
      },
      async inspect(files: readonly ArchiveFile[]) {
        if (!workspace.peek() || busy.peek()) return false;
        const version = generation;
        busy.value = true;
        error.value = null;
        notice.value = "";
        plan.value = null;
        approved.value = false;
        progress.value = "Reading archive…";
        try {
          const result = await planMailArchive(files, {
            source: source.peek(),
            mboxDialect: mboxDialect.peek(),
            provider: planProvider(),
            inflate,
            hash,
            signal: controller.signal,
            progress: (count) => {
              if (current(version)) progress.value = `Reviewed ${count} source items…`;
            },
          });
          if (!current(version)) return false;
          plan.value = result;
          progress.value = `${result.entries.length} source items reviewed.`;
          void loadSpace(version);
          return true;
        } catch (caught) {
          if (current(version)) error.value = errorMessage(caught);
          return false;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
      clearPreview,
      stop() {
        generation++;
        reading++;
        controller.abort();
        controller = new AbortController();
        busy.value = false;
        loading.value = false;
        approved.value = false;
        plan.value = null;
        needsReport.value = Boolean(pendingJobId.peek());
        notice.value = pendingJobId.peek()
          ? "Stopped locally. The server may finish the current item. Refresh its report before resuming."
          : "Archive preview stopped.";
        progress.value = "";
      },
      async review(id = pendingJobId.peek()) {
        if (!workspace.peek() || !id || busy.peek()) return false;
        const version = generation;
        busy.value = true;
        error.value = null;
        try {
          const result = await readReport(id, version);
          if (!result || !current(version)) return false;
          report.value = result;
          pendingJobId.value = id;
          needsReport.value = false;
          progress.value = "";
          notice.value = result.reconciled
            ? "All expected source items are accounted for as imported or duplicate."
            : "This import is not fully reconciled. Review missing, pending, rejected and failed items.";
          return true;
        } catch (caught) {
          if (current(version)) {
            error.value = errorMessage(caught);
            if (caught instanceof ApiError && caught.status === 404) needsReport.value = false;
          }
          return false;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
      async moreReport() {
        const old = report.peek();
        if (!old?.nextCursor || !workspace.peek() || busy.peek()) return false;
        const version = generation;
        busy.value = true;
        error.value = null;
        try {
          const result = await archiveApi.call(c.readMailImport, {
            params: { id: old.job.id },
            query: { cursor: old.nextCursor },
            signal: controller.signal,
          });
          if (!current(version)) return false;
          report.value = { ...result, entries: [...old.entries, ...result.entries] };
          return true;
        } catch (caught) {
          if (current(version)) error.value = errorMessage(caught);
          return false;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
      async resume(id: string) {
        if (!workspace.peek() || busy.peek()) return false;
        const version = generation;
        busy.value = true;
        error.value = null;
        try {
          const result = await readReport(id, version);
          if (!result || !current(version)) return false;
          report.value = result;
          pendingJobId.value = id;
          source.value = result.job.source;
          mailboxId.value = result.job.mailboxId;
          name.value = result.job.name;
          plan.value = null;
          approved.value = false;
          notice.value = "";
          needsReport.value = true;
          if (result.job.source === "mbox")
            mboxDialect.value = savedMboxDialect(result.job.metadata);
          const saved = savedProvider(result.job.metadata);
          legacy = (result.job.source === "eml" || result.job.source === "mbox") && !saved;
          provider.value = result.job.source === "proton" ? "proton" : (saved ?? "other");
          needsReport.value = false;
          notice.value =
            result.job.state === "complete"
              ? "This import is complete. Its report is available below."
              : "Select the same source archive again, review the preview and resume. Committed items will be reconciled.";
          return true;
        } catch (caught) {
          if (current(version)) error.value = errorMessage(caught);
          return false;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
      async run() {
        const preview = plan.peek();
        if (!preview || !canImport.peek()) return false;
        const saved = report.peek()?.job;
        if (saved?.id === pendingJobId.peek() && saved.source === "mbox") {
          try {
            const dialect = savedMboxDialect(saved.metadata);
            if (
              preview.source !== "mbox" ||
              mboxDialect.peek() !== dialect ||
              preview.metadata !== saved.metadata
            )
              throw new ApiError(
                422,
                "mbox_recovery_mismatch",
                "The archive or MBOX dialect does not match this journal. Reopen the journal and select the same unchanged archive.",
              );
          } catch (caught) {
            approved.value = false;
            needsReport.value = true;
            error.value = errorMessage(caught);
            return false;
          }
        }
        const version = generation,
          id = pendingJobId.peek() ?? newId();
        const parsed = c.importJobInput.safeParse({
          id,
          mailboxId: mailboxId.peek(),
          name: name.peek(),
          source: preview.source,
          expectedCount: preview.entries.length,
          metadata: preview.metadata,
        });
        if (!parsed.success) {
          error.value = parsed.error.issues[0]?.message ?? "Review the import settings.";
          return false;
        }
        pendingJobId.value = id;
        busy.value = true;
        error.value = null;
        notice.value = "";
        approved.value = false;
        const input = parsed.data;
        try {
          await archiveApi.call(c.createMailImport, { body: input, signal: controller.signal });
          if (!current(version)) return false;
          let done = 0;
          for (const page of entryPages(preview.entries)) {
            if (!current(version)) return false;
            const result = await archiveApi.call(c.registerImportEntries, {
              params: { id },
              body: { entries: page.map((item) => item.input) },
              signal: controller.signal,
            });
            if (!current(version)) return false;
            const registered = registrationReceipt(page, result.entries);
            for (const item of page) {
              if (!current(version)) return false;
              const entry = registered.get(item.input.sourceKey)!;
              progress.value = `${done} of ${preview.entries.length} source items accounted for.`;
              if (entry.state !== "imported" && entry.state !== "duplicate") {
                if (item.issue)
                  await archiveApi.call(c.rejectImportEntry, {
                    params: { id, entryId: entry.id },
                    body: { reason: item.issue },
                    signal: controller.signal,
                  });
                else {
                  for (const file of item.files ?? []) {
                    if (!current(version)) return false;
                    const content = await file.read();
                    if (!current(version)) return false;
                    await archiveApi.call(uploadImportAttachment, {
                      params: { id, entryId: entry.id, attachmentId: file.id },
                      body: new Uint8Array(content),
                      signal: controller.signal,
                    });
                  }
                  if (!current(version)) return false;
                  const bytes = await item.read();
                  if (!current(version)) return false;
                  await archiveApi.call(c.uploadImportMessage, {
                    params: { id, entryId: entry.id },
                    body: new Uint8Array(bytes),
                    signal: controller.signal,
                  });
                }
              }
              done++;
            }
          }
          if (!current(version)) return false;
          const result = await archiveApi.call(c.completeMailImport, {
            params: { id },
            signal: controller.signal,
          });
          if (!current(version)) return false;
          report.value = await readReport(id, version);
          if (!current(version)) return false;
          notice.value = result.reconciled
            ? "Import reconciled. All expected source items were imported or matched an existing copy."
            : "Import finished with rejected source items. Migration is not ready; keep Proton and the original archive until these are resolved.";
          progress.value = `${done} of ${preview.entries.length} source items accounted for.`;
          busy.value = false;
          void loadJobs();
          return true;
        } catch (caught) {
          if (current(version)) {
            needsReport.value = true;
            error.value = errorMessage(caught);
            notice.value =
              "The import has a saved journal. Refresh its report before retrying or resuming; do not start another job for the same archive.";
          }
          return false;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
      async reportFile() {
        if (!workspace.peek() || busy.peek() || !pendingJobId.peek()) return null;
        const version = generation;
        busy.value = true;
        error.value = null;
        try {
          const result = await readReport(pendingJobId.peek()!, version, true);
          return current(version) && result
            ? JSON.stringify(
                {
                  format: "senlo-import-report",
                  version: 1,
                  exportedAt: new Date().toISOString(),
                  snapshotComplete: result.entries.length === result.counts.registered,
                  ...result,
                },
                null,
                2,
              )
            : null;
        } catch (caught) {
          if (current(version)) error.value = errorMessage(caught);
          return null;
        } finally {
          if (current(version)) busy.value = false;
        }
      },
    };
  },
);
export type MailTransferModel = InstanceType<typeof MailTransferModel>;
