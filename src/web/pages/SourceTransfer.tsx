import { useComputed, useModel, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useRef } from "preact/hooks";
import type { ComponentChildren, TargetedEvent } from "preact";
import type { Signal } from "@preact/signals-core";
import {
  SOURCE_FOLDER_GROUPS,
  mappedSourceFolder,
  offeredTargets,
} from "../../core/source-folder-mapping.ts";
import type { SourceFolder } from "../../core/contracts/mail.ts";
import { SourceTransferModel } from "../../core/models/source-transfer.ts";
import { ArchiveReviewCleanupModel } from "../../core/models/archive-review-cleanup.ts";
import { browserArchiveFiles } from "../archive-files.ts";
import {
  browserArchiveReviewCleanup,
  createManagedBrowserArchiveStore,
} from "../archive-review-storage.ts";
import { sourceImportRecovery } from "../lib/source-import-recovery.ts";
import { browserSourceMappingLegacyGuard } from "../lib/source-mapping-legacy-guard.ts";
import { Alert, Notice } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { useServices } from "../services.ts";
import { usePressed } from "../lib/pressed.ts";

const field =
  "min-h-11 min-w-0 w-full rounded-control border border-line bg-surface px-3 py-2 text-base text-ink";
const reasons: Record<string, string> = {
  missing_content: "Missing message content",
  encrypted_source: "Encrypted source",
  unsupported_format: "Unsupported format",
  invalid_metadata: "Missing or invalid metadata",
  too_large: "Exceeds the supported item bound",
};
/** Development-only assembled journey while v2 product acceptance is unfinished. */
export function SourceTransfer({
  portable = false,
  activity,
}: { portable?: boolean; activity?: Signal<boolean>; children?: ComponentChildren } = {}) {
  const { api, session, organizations } = useServices();
  const context = useComputed(() => {
    const user = session.user.value,
      org = organizations.activeId.value,
      role = organizations.myRole.value;
    return session.status.value === "signed-in" &&
      !session.pending.value &&
      organizations.status.value === "ready" &&
      !organizations.switching.value &&
      organizations.canManage.value &&
      user &&
      org
      ? `${user.id}:${org}:${role}`
      : null;
  });
  const recoveryKey = useComputed(() =>
    context.value ? JSON.stringify([session.user.value!.id, organizations.activeId.value!]) : null,
  );
  const cleanup = useModel(
    () => new ArchiveReviewCleanupModel(browserArchiveReviewCleanup, context, recoveryKey),
  );
  const model = useModel(
    () =>
      new SourceTransferModel(
        api,
        context,
        (signal) => createManagedBrowserArchiveStore({ scope: recoveryKey.peek()!, signal }),
        () => crypto.randomUUID(),
        { store: sourceImportRecovery, key: recoveryKey },
        undefined,
        browserSourceMappingLegacyGuard(() => recoveryKey.peek()),
      ),
  );
  const folder = useRef<HTMLInputElement>(null),
    files = useRef<HTMLInputElement>(null);
  const pressed = usePressed(),
    cleanupPressed = usePressed();
  const disabled = useComputed(() => !context.value || model.busy.value);
  const locked = useComputed(() => disabled.value || !!model.intent.value);
  useSignalEffect(() => {
    const busy = model.busy.value;
    if (activity) activity.value = busy;
    return () => {
      if (activity) activity.value = false;
    };
  });
  useSignalEffect(() => {
    void context.value;
    if (folder.current) folder.current.value = "";
    if (files.current) files.current.value = "";
  });
  useSignalEffect(() => {
    if (!model.busy.value && !model.summary.value) {
      if (folder.current) folder.current.value = "";
      if (files.current) files.current.value = "";
    }
  });
  function choose(event: TargetedEvent<HTMLInputElement>) {
    const selection = event.currentTarget.files;
    if (selection?.length) {
      const files = browserArchiveFiles(selection, { flattenDirectory: true });
      if (portable) void model.inspectEvidence(files);
      else void model.inspect(files);
    }
  }
  async function downloadRecord(ordinal: number) {
    const key = context.peek(),
      selection = model.summary.peek();
    const record = await model.record(ordinal);
    if (!record || key !== context.peek() || selection !== model.summary.peek()) return;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(record, null, 2)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `source-item-${ordinal + 1}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <div class="flex min-w-0 flex-col gap-6">
      <Show
        when={() => !portable}
        fallback={<h2 class="text-xl font-semibold">Review original files before importing</h2>}
      >
        <PageHeader
          title="Review a large mail archive"
          description="Local preview: inspect Proton, EML or MBOX sources, then keep and import them."
        />
      </Show>
      <p class="text-sm text-muted">
        This development preview is still being completed. Keep the original archive. Real-mailbox
        migration, custom-label/category mappings and release acceptance remain unfinished.{" "}
        <a class="underline" href="/app/mail-transfer">
          Return to Import / export
        </a>
      </p>
      <Show when={() => !context.value}>
        <p role="status">
          Choose a settled workspace with an owner or admin role to review an import.
        </p>
      </Show>
      <Show when={context}>
        <Show when={() => !model.recoveryReady.value}>
          <Alert>
            Private import recovery is unavailable. Existing references have been kept. Restore tab
            storage before starting or resuming an import.
          </Alert>
          <Button
            variant="secondary"
            disabled={disabled.value}
            busy={pressed.busy("recovery", model.busy.value)}
            onClick={() => void pressed.press("recovery", () => model.reloadRecovery())}
          >
            Retry private recovery storage
          </Button>
        </Show>
        <Show when={model.pendingRecovery}>
          <p role="status" class="text-sm">
            This tab has an import we couldn't confirm. Refresh it, then resume the same import. New
            imports wait until then; keep the original archive.
          </p>
        </Show>
        <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={model.notice}>{(message) => <Notice>{message}</Notice>}</Show>
        <Show when={model.progress}>
          {(message) => (
            <p role="status" class="text-sm text-muted">
              {message}
            </p>
          )}
        </Show>
        <Card>
          <section aria-label="Source selection" class="flex flex-col gap-4">
            <h2 class="font-semibold">1. Select the source and destination</h2>
            <div class="grid gap-4 sm:grid-cols-2">
              <Show
                when={() => !portable}
                fallback={
                  <p class="text-sm text-muted">
                    Original format:{" "}
                    {model.summary.value?.source ?? "detected after archive verification"}
                  </p>
                }
              >
                <label class="flex min-w-0 flex-col gap-2 text-sm">
                  Archive format
                  <select
                    aria-label="Archive format"
                    class={field}
                    disabled={locked.value}
                    value={model.source.value}
                    onChange={(e) => {
                      model.source.value = e.currentTarget.value as typeof model.source.value;
                    }}
                  >
                    <option value="proton">Proton Export Tool — EML + JSON</option>
                    <option value="eml">EML messages</option>
                    <option value="mbox">MBOX mailbox</option>
                  </select>
                </label>
              </Show>
              <label class="flex min-w-0 flex-col gap-2 text-sm">
                Destination inbox
                <select
                  aria-label="Destination inbox"
                  class={field}
                  disabled={locked.value}
                  value={model.mailboxId.value}
                  onChange={(e) => {
                    model.mailboxId.value = e.currentTarget.value;
                  }}
                >
                  <option value="">Choose an inbox</option>
                  <For each={model.mailboxes} getKey={(box) => box.id}>
                    {(box) => <option value={box.id}>{box.address}</option>}
                  </For>
                </select>
              </label>
              <label class="flex min-w-0 flex-col gap-2 text-sm">
                Import name
                <input
                  aria-label="Import name"
                  class={field}
                  disabled={locked.value}
                  maxLength={200}
                  value={model.name.value}
                  onInput={(e) => {
                    model.name.value = e.currentTarget.value;
                  }}
                />
              </label>
              <Show when={() => !portable && model.source.value === "mbox"}>
                <label class="flex min-w-0 flex-col gap-2 text-sm">
                  MBOX dialect
                  <select
                    aria-label="MBOX dialect"
                    class={field}
                    disabled={locked.value}
                    value={model.mboxDialect.value}
                    onChange={(e) => {
                      model.mboxDialect.value = e.currentTarget.value as "mboxrd" | "mboxo";
                    }}
                  >
                    <option value="mboxrd">mboxrd — remove one escaping &gt;</option>
                    <option value="mboxo">mboxo — unescape &gt;From only</option>
                  </select>
                </label>
              </Show>
            </div>
            <Show
              when={() => !portable}
              fallback={
                <p class="text-sm text-muted">
                  Select source-evidence.json and every unchanged ZIP volume from one export. Keep
                  volumes zipped. Every original file is verified locally before this fresh source
                  review; choose the destination and approve separately.
                </p>
              }
            >
              <p class="text-sm text-muted">
                Extract ZIPs first. A Proton folder needs labels.json, metadata JSON and decrypted
                EML. Missing or unsupported messages remain visible as rejections. For MBOX, select
                the exporter's quoting dialect. Selecting files only inspects them locally.
              </p>
            </Show>
            <label class="flex min-w-0 flex-col gap-2 text-sm">
              {portable ? "Source archive folder" : "Archive folder"}
              <input
                ref={folder}
                class={field}
                type="file"
                multiple
                {...{ webkitdirectory: true }}
                disabled={disabled.value || !cleanup.supported.value}
                onChange={choose}
              />
            </label>
            <Show when={() => portable || model.source.value !== "proton"}>
              <label class="flex min-w-0 flex-col gap-2 text-sm">
                {portable ? "source-evidence.json and ZIP volumes" : "Message files"}
                <input
                  ref={files}
                  class={field}
                  type="file"
                  multiple
                  accept={
                    portable ? ".json,.zip" : model.source.value === "eml" ? ".eml" : ".mbox,.mbx"
                  }
                  disabled={disabled.value || !cleanup.supported.value}
                  onChange={choose}
                />
              </label>
            </Show>
            <div class="flex flex-wrap gap-2">
              <Button variant="secondary" disabled={!context.value} onClick={() => model.stop()}>
                Stop locally / clear files
              </Button>
              <Button
                variant="ghost"
                disabled={
                  disabled.value || !model.recoveryReady.value || !!model.pendingRecovery.value
                }
                onClick={() => model.newImport()}
              >
                New import
              </Button>
            </div>
            <p class="text-sm text-muted">
              Stopping clears the current browser selection and its review indexes. A server request
              may finish; its record stays available. New import closes this review without deleting
              that record.
            </p>
          </section>
        </Card>
        <Show when={model.summary}>
          {(summary) => (
            <Card>
              <section aria-label="Source review" class="flex flex-col gap-4">
                <h2 class="font-semibold">2. Review the proposed mapping</h2>
                <p>
                  {summary.totalCount} source items · {summary.readyCount} ready ·{" "}
                  {summary.rejectedCount} rejected · {summary.unrecognizedCount} unrecognized files
                </p>
                <p class="text-sm text-muted">
                  Dates, destination folders, read/star state and retained source labels appear
                  below. Custom and archive folders land in Inbox, marked read; scheduled or outbox
                  mail becomes an unscheduled draft. Review date fallbacks and shortened fields in
                  the full source record. Rejected items and unrecognized files are retained as
                  evidence and never become blank messages.
                </p>
                <fieldset class="flex flex-col gap-3" disabled={!model.canEditFolderMapping.value}>
                  <legend class="font-medium">Folder group destinations</legend>
                  <p class="text-sm text-muted">
                    These choices apply to every matching source group, including later pages.
                    Original labels, read/star state, dates and message origins stay preserved.
                    Historical Spam stays classified; existing identical copies keep their edits.
                    Choices lock when this import request starts.
                  </p>
                  <div class="grid gap-3 sm:grid-cols-2">
                    {SOURCE_FOLDER_GROUPS.map((group) => (
                      <label
                        class="flex min-w-0 flex-col gap-1 text-sm"
                        key={`${group.originFolder}/${group.from}`}
                      >
                        <span>
                          {group.originFolder} origin / {group.from} →
                        </span>
                        <select
                          class={field}
                          aria-label={`${group.originFolder} origin / ${group.from} destination`}
                          value={mappedSourceFolder(
                            { folder: group.from, originFolder: group.originFolder },
                            model.folderMapping.value,
                          )}
                          onChange={(event) =>
                            model.setFolderMapping(
                              group.originFolder,
                              group.from,
                              event.currentTarget.value as SourceFolder,
                            )
                          }
                        >
                          {offeredTargets(group).map((target) => (
                            <option key={target} value={target}>
                              {target === "archive" ? `${group.originFolder}, marked read` : target}
                              {target === group.from ? " (keep source)" : ""}
                            </option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>
                </fieldset>
                <Show when={() => !!model.intent.value}>
                  <p class="text-sm text-muted">
                    Folder choices are locked for this import. Refresh and resume the same choices.
                  </p>
                </Show>
                <ol
                  aria-label="Source item preview"
                  class="divide-y divide-line border-y border-line"
                >
                  <For
                    each={() => model.preview.value?.entries ?? []}
                    getKey={(item) => item.sourceKey}
                  >
                    {(item) => (
                      <li class="flex min-w-0 flex-col gap-1 py-3 text-sm">
                        <strong class="break-all">
                          {item.ordinal + 1}. {item.filename}
                        </strong>
                        <p>
                          {item.issue ? reasons[item.issue] : "Ready"} · Folder: {item.folder} →{" "}
                          {mappedSourceFolder(item, model.folderMapping.value)} ·{" "}
                          {item.receivedAt ?? "No usable date"}
                        </p>
                        <p>
                          {item.unread ? "Unread" : "Read"}
                          {item.starred ? " · Starred" : ""} · {item.labelCount} source labels ·{" "}
                          {item.attachmentCount == null
                            ? "File count unknown"
                            : `${item.attachmentCount} files`}
                        </p>
                        <p class="break-words text-muted">
                          {item.labels.join(", ") || "No source labels"}
                        </p>
                        <For each={() => item.notes}>
                          {(note) => <p class="break-words text-muted">{note}</p>}
                        </For>
                        <Show
                          when={() =>
                            item.filenameShortened || item.labelsShortened || item.notesShortened
                          }
                        >
                          <p class="text-muted">
                            This preview is shortened. Download the full source record for review.
                          </p>
                        </Show>
                        <Show when={() => item.contentTruncated}>
                          <p class="text-muted">
                            The reading view is shortened; original message bytes remain complete.
                          </p>
                        </Show>
                        <Button
                          variant="ghost"
                          disabled={disabled.value}
                          busy={pressed.busy(`record:${item.ordinal}`, model.busy.value)}
                          onClick={() =>
                            void pressed.press(`record:${item.ordinal}`, () =>
                              downloadRecord(item.ordinal),
                            )
                          }
                        >
                          Download source record {item.ordinal + 1}
                        </Button>
                      </li>
                    )}
                  </For>
                </ol>
                <div class="flex flex-wrap gap-2">
                  <Button
                    variant="ghost"
                    disabled={disabled.value}
                    busy={pressed.busy("preview-first", model.busy.value)}
                    onClick={() => void pressed.press("preview-first", () => model.previewPage())}
                  >
                    First source items
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={disabled.value || !model.preview.value?.nextCursor}
                    busy={pressed.busy("preview-next", model.busy.value)}
                    onClick={() =>
                      void pressed.press("preview-next", () => model.previewPage(true))
                    }
                  >
                    Next source items
                  </Button>
                </div>
                <Show when={() => summary.unrecognizedCount > 0}>
                  <section aria-label="Unrecognized files" class="flex flex-col gap-2">
                    <h3 class="font-medium">Unrecognized files stay as source evidence</h3>
                    <ul class="text-sm">
                      <For
                        each={() => model.unknownFiles.value?.files ?? []}
                        getKey={(file) => file.path}
                      >
                        {(file) => (
                          <li class="break-all">
                            {file.path} · {file.size} bytes
                          </li>
                        )}
                      </For>
                    </ul>
                    <div class="flex flex-wrap gap-2">
                      <Button
                        variant="ghost"
                        disabled={disabled.value}
                        busy={pressed.busy("unknown-first", model.busy.value)}
                        onClick={() =>
                          void pressed.press("unknown-first", () => model.unknownPage())
                        }
                      >
                        First unrecognized files
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={disabled.value || !model.unknownFiles.value?.nextCursor}
                        busy={pressed.busy("unknown-next", model.busy.value)}
                        onClick={() =>
                          void pressed.press("unknown-next", () => model.unknownPage(true))
                        }
                      >
                        Next unrecognized files
                      </Button>
                    </div>
                  </section>
                </Show>
                <label class="flex items-start gap-3 text-sm">
                  <input
                    type="checkbox"
                    checked={model.approved.value}
                    disabled={
                      disabled.value ||
                      model.needsRefresh.value ||
                      model.report.value?.publication.state === "complete"
                    }
                    onChange={(e) => {
                      model.approved.value = e.currentTarget.checked;
                    }}
                  />
                  I reviewed the destination, original → import folder choices, date mappings,
                  rejections and retained source metadata.
                </label>
                <Button
                  disabled={!model.canRun.value}
                  busy={pressed.busy("run", model.busy.value)}
                  onClick={() => void pressed.press("run", () => model.run())}
                >
                  {model.intent.value
                    ? "Resume reviewed import"
                    : "Retain and import reviewed mail"}
                </Button>
                <p class="text-sm text-muted">
                  This action uploads the selected source files, including unknown and rejected
                  evidence, and imports ready messages. Imports never send mail or trigger
                  forwarding, classification or Notion actions. Existing identical messages keep
                  their current edits.
                </p>
              </section>
            </Card>
          )}
        </Show>
        <Show when={model.intent}>
          {(saved) => (
            <Card>
              <section aria-label="Import progress" class="flex flex-col gap-3">
                <h2 class="font-semibold">3. Review durable progress</h2>
                <p class="break-all text-sm">
                  {saved.name} · Import ID {saved.id}
                </p>
                <Show when={model.job}>
                  {(receipt) => (
                    <p class="text-sm">
                      Retained source files: {receipt.verifiedFiles} /{" "}
                      {receipt.root.sourceFileCount}. Verified item records:{" "}
                      {receipt.items.verifiedCount} / {receipt.root.totalCount}.
                    </p>
                  )}
                </Show>
                <Button
                  variant="secondary"
                  disabled={disabled.value}
                  busy={pressed.busy("refresh", model.busy.value)}
                  onClick={() => void pressed.press("refresh", () => model.refresh())}
                >
                  Refresh progress
                </Button>
                <Show when={model.report}>
                  {(page) => (
                    <>
                      <p role="status">
                        {page.publication.importedCount} imported ·{" "}
                        {page.publication.duplicateCount} duplicate ·{" "}
                        {page.publication.rejectedCount} source rejections ·{" "}
                        {page.publication.failedCount} failed · {page.publication.pendingCount}{" "}
                        pending · {page.publication.unavailableCount} unavailable
                      </p>
                      <p class="text-sm text-muted">
                        Processed source items: {page.publication.processedSourceItems} /{" "}
                        {page.publication.totalCount}.{" "}
                        {page.publication.reconciled
                          ? "Source accounting complete."
                          : "Not every item is accounted for yet."}{" "}
                        Rejections require review even when accounting is complete.
                      </p>
                      <ol
                        aria-label="Publication report"
                        class="divide-y divide-line border-y border-line"
                      >
                        <For each={() => page.items} getKey={(item) => item.sourceItemId}>
                          {(item) => (
                            <li class="break-all py-3 text-sm">
                              {item.ordinal + 1}. {item.preview.filename} ·{" "}
                              {item.issue
                                ? reasons[item.issue]
                                : (item.entry?.state ?? "Not yet registered")}
                              {item.entry?.reason ? ` · ${item.entry.reason}` : ""}
                              {item.preview.filenameShortened ? " · Filename shortened" : ""}
                            </li>
                          )}
                        </For>
                      </ol>
                      <div class="flex flex-wrap gap-2">
                        <Button
                          variant="ghost"
                          disabled={disabled.value}
                          busy={pressed.busy("report-first", model.busy.value)}
                          onClick={() =>
                            void pressed.press("report-first", () => model.reportPage())
                          }
                        >
                          First report items
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={disabled.value || page.nextOrdinal === null}
                          busy={pressed.busy("report-next", model.busy.value)}
                          onClick={() =>
                            void pressed.press("report-next", () => model.reportPage(true))
                          }
                        >
                          Next report items
                        </Button>
                      </div>
                    </>
                  )}
                </Show>
              </section>
            </Card>
          )}
        </Show>
        <Card>
          <section aria-label="Retained imports" class="flex flex-col gap-3">
            <h2 class="font-semibold">Reopen a retained import</h2>
            <p class="text-sm text-muted">
              Reports use bounded pages. Reopening reads progress; it never resumes work
              automatically.
            </p>
            <ul class="flex flex-col gap-2">
              <For each={model.journals} getKey={(journal) => journal.id}>
                {(journal) => (
                  <li class="flex flex-wrap items-center gap-3 text-sm">
                    <span class="min-w-0 flex-1 break-all">
                      {journal.name} · {journal.root.totalCount} source items
                    </span>
                    <Button
                      variant="secondary"
                      disabled={
                        disabled.value ||
                        (!!model.pendingRecovery.value &&
                          model.pendingRecovery.value.id !== journal.id)
                      }
                      busy={pressed.busy(`open:${journal.id}`, model.busy.value)}
                      onClick={() =>
                        void pressed.press(`open:${journal.id}`, () => model.open(journal.id))
                      }
                    >
                      Open {journal.name}
                    </Button>
                  </li>
                )}
              </For>
            </ul>
            <div class="flex flex-wrap gap-2">
              <Button
                variant="ghost"
                disabled={disabled.value}
                busy={pressed.busy("load", model.busy.value)}
                onClick={() => void pressed.press("load", () => model.loadJournals())}
              >
                Refresh imports
              </Button>
              <Button
                variant="secondary"
                disabled={disabled.value || !model.nextJournal.value}
                busy={pressed.busy("load-next", model.busy.value)}
                onClick={() =>
                  void pressed.press("load-next", () =>
                    model.loadJournals(model.nextJournal.peek()!),
                  )
                }
              >
                Next imports
              </Button>
            </div>
          </section>
        </Card>
        <Card>
          <section aria-label="Local review storage" class="flex flex-col gap-3">
            <h2 class="font-semibold">Local review storage</h2>
            <p class="text-sm text-muted">
              Cleanup removes abandoned temporary review indexes registered to this account and
              workspace. Active reviews stay available in their tabs. Keep your original archive for
              reselection.
            </p>
            <Show when={() => !cleanup.supported.value}>
              <Alert>
                This browser cannot coordinate private review storage. Use a browser with IndexedDB
                and Web Locks, then reload to select an archive. Server reports remain available.
              </Alert>
            </Show>
            <Show when={cleanup.error}>{(message) => <Alert>{message}</Alert>}</Show>
            <Show when={cleanup.summary}>
              {(page) => (
                <p role="status" class="text-sm">
                  Local cleanup: {page.removed} removed · {page.inUse} in use · {page.kept} left
                  untouched · {page.failed} need retry.
                  {page.nextCursor
                    ? " More local reviews remain to check."
                    : " This check reached the end of the current page sequence."}
                </p>
              )}
            </Show>
            <div class="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                disabled={!context.value || cleanup.busy.value || !cleanup.supported.value}
                busy={cleanupPressed.busy("check", cleanup.busy.value)}
                onClick={() => void cleanupPressed.press("check", () => cleanup.cleanup())}
              >
                Check abandoned reviews
              </Button>
              <Button
                variant="ghost"
                disabled={!context.value || cleanup.busy.value || !cleanup.page.value?.nextCursor}
                busy={cleanupPressed.busy("continue", cleanup.busy.value)}
                onClick={() => void cleanupPressed.press("continue", () => cleanup.cleanup(true))}
              >
                Continue cleanup
              </Button>
            </div>
            <p class="text-sm text-muted">
              Counts describe this cleanup pass. Retry a check to revisit cleanup failures.
            </p>
          </section>
        </Card>
      </Show>
    </div>
  );
}
