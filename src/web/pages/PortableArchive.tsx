import { useComputed, useModel, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useRef } from "preact/hooks";
import type { TargetedEvent } from "preact";
import { PortableArchiveModel } from "../../core/models/portable-archive.ts";
import { ArchiveReviewCleanupModel } from "../../core/models/archive-review-cleanup.ts";
import { browserArchiveFiles } from "../archive-files.ts";
import {
  browserArchiveReviewCleanup,
  createManagedBrowserArchiveStore,
} from "../archive-review-storage.ts";
import { portableImportRecovery } from "../lib/portable-import-recovery.ts";
import { useServices } from "../services.ts";
import { Alert, Notice } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { usePressed } from "../lib/pressed.ts";
const field = "w-full rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink";
export function PortableArchive() {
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
    }),
    scope = useComputed(() =>
      context.value
        ? JSON.stringify([session.user.value!.id, organizations.activeId.value!])
        : null,
    );
  const cleanup = useModel(
    () => new ArchiveReviewCleanupModel(browserArchiveReviewCleanup, context, scope),
  );
  const model = useModel(
    () =>
      new PortableArchiveModel(
        api,
        context,
        scope,
        (signal) => {
          const key = scope.peek();
          if (!key) throw new Error("Archive context changed.");
          return createManagedBrowserArchiveStore({ scope: key, signal });
        },
        portableImportRecovery,
        () => crypto.randomUUID(),
        () => new Date().toISOString(),
      ),
  );
  const folder = useRef<HTMLInputElement>(null),
    files = useRef<HTMLInputElement>(null),
    downloadUrl = useRef<string | null>(null);
  const pressed = usePressed(),
    cleanupPressed = usePressed();
  const disabled = useComputed(() => !context.value || model.busy.value),
    supported = browserArchiveReviewCleanup.supported();
  function clearDownload() {
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
    downloadUrl.current = null;
  }
  useSignalEffect(() => {
    void context.value;
    void model.mode.value;
    clearDownload();
    if (folder.current) folder.current.value = "";
    if (files.current) files.current.value = "";
    return clearDownload;
  });
  useSignalEffect(() => {
    if (!model.busy.value && !model.root.value) {
      if (folder.current) folder.current.value = "";
      if (files.current) files.current.value = "";
    }
  });
  function choose(event: TargetedEvent<HTMLInputElement>) {
    const selected = event.currentTarget.files;
    if (selected?.length)
      void model.inspect(browserArchiveFiles(selected, { flattenDirectory: true }));
  }
  function save(file: { bytes: Uint8Array; filename: string } | null, type: string) {
    if (!file) return;
    clearDownload();
    const url = URL.createObjectURL(new Blob([new Uint8Array(file.bytes)], { type }));
    downloadUrl.current = url;
    const link = document.createElement("a");
    link.href = url;
    link.download = file.filename;
    link.click();
  }
  async function details(ordinal: number, source = false) {
    const key = context.peek();
    const file = source ? await model.sourceText(ordinal) : await model.details(ordinal);
    if (key && key === context.peek())
      save(file, source ? "application/octet-stream" : "application/json");
  }
  function stop() {
    clearDownload();
    model.stop();
  }
  return (
    <div class="flex min-w-0 flex-col gap-6">
      <PageHeader
        title="Portable mailbox archives"
        description="Save a complete mailbox archive, verify its files, then restore it into an inbox you own."
      />
      <p class="text-sm text-muted">
        Development preview. Keep your original archives until the saved copy has been verified and
        every restore outcome reviewed.{" "}
        <a class="underline" href="/app/mail-transfer">
          Return to Import / export
        </a>
      </p>
      <p class="text-sm text-muted">
        Mailbox archives contain messages, files and their preserved source evidence. Rejected and
        unrecognized files in separate source imports can be saved with{" "}
        <a class="underline" href="/app/mail-transfer/source-archive-preview">
          original source archives
        </a>
        . Keep the original Proton/EML/MBOX source until its saved copy is verified.
      </p>
      <nav aria-label="Archive operation" class="flex flex-wrap gap-2">
        <Button
          variant={model.mode.value === "export" ? "primary" : "secondary"}
          disabled={disabled.value || (model.exportStarted.value && !model.complete.value)}
          onClick={() => model.switchMode("export")}
        >
          Export mailbox
        </Button>
        <Button
          variant={model.mode.value === "restore" ? "primary" : "secondary"}
          disabled={disabled.value || (model.exportStarted.value && !model.complete.value)}
          onClick={() => model.switchMode("restore")}
        >
          Restore portable archive
        </Button>
        <Button variant="ghost" disabled={!context.value} onClick={stop}>
          Stop locally / clear archive
        </Button>
      </nav>
      <Show when={() => !context.value}>
        <Alert>
          Mailbox archive export and restore require an owner or admin in the current workspace.
        </Alert>
      </Show>
      <Show when={() => !supported}>
        <Alert>
          This browser cannot create private archive indexes. Use a browser with IndexedDB and Web
          Locks for export or file verification. Saved restore reports stay readable.
        </Alert>
      </Show>
      <Show when={model.error}>
        {(message) => (
          <Alert>
            {message}
            {model.exportStarted.value && !model.complete.value && !model.volume.value
              ? " Stop locally to start a fresh export."
              : ""}
          </Alert>
        )}
      </Show>
      <Show when={model.recoveryError}>
        {(message) => (
          <Alert>
            {message}
            <Button
              variant="secondary"
              disabled={disabled.value}
              busy={pressed.busy("recovery", model.busy.value)}
              onClick={() => void pressed.press("recovery", () => model.reloadRecovery())}
            >
              Retry private restore recovery
            </Button>
          </Alert>
        )}
      </Show>
      <Show when={model.notice}>{(message) => <Notice>{message}</Notice>}</Show>
      <Show when={model.progress}>
        {(message) => (
          <p role="status" class="text-sm text-muted">
            {message}
          </p>
        )}
      </Show>
      <Show when={() => model.mode.value === "export"}>
        <Card>
          <section aria-label="Mailbox archive export" class="flex min-w-0 flex-col gap-4">
            <h2 class="font-semibold">Save every volume, then manifest.json</h2>
            <label class="flex flex-col gap-1 text-sm">
              Mailbox to export
              <select
                aria-label="Mailbox to export"
                class={field}
                value={model.mailboxId.value}
                disabled={disabled.value || model.exportStarted.value}
                onChange={(event) => {
                  model.mailboxId.value = event.currentTarget.value;
                }}
              >
                <option value="">Choose an inbox</option>
                <For each={model.mailboxes}>
                  {(box) => <option value={box.id}>{box.address}</option>}
                </For>
              </select>
            </label>
            <p class="text-sm text-muted">
              Each ZIP volume is prepared separately. A final inventory recheck produces
              manifest.json only after all volumes are acknowledged. Earlier volumes alone are an
              incomplete archive. Keep the suggested filenames together in one folder. Stopping or
              reloading requires a fresh export.
            </p>
            <Button
              disabled={
                disabled.value || !supported || !model.mailboxId.value || model.exportStarted.value
              }
              busy={pressed.busy("export", model.busy.value)}
              onClick={() => void pressed.press("export", () => model.startExport())}
            >
              Prepare mailbox archive
            </Button>
            <Show when={model.volume}>
              {(part) => (
                <div class="flex min-w-0 flex-col gap-3">
                  <p class="break-all text-sm">
                    Volume {part.index}: {part.filename} · {part.size.toLocaleString()} bytes
                  </p>
                  <Button
                    disabled={disabled.value}
                    onClick={() => save(model.downloadVolume(), "application/zip")}
                  >
                    Download volume {part.index}
                  </Button>
                  <label class="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={model.saved.value}
                      disabled={disabled.value || !model.offered.value}
                      onChange={(event) => {
                        model.saved.value = event.currentTarget.checked;
                      }}
                    />
                    I saved this volume and will keep it with manifest.json.
                  </label>
                  <Button
                    disabled={!model.canNext.value}
                    busy={pressed.busy("next", model.busy.value)}
                    onClick={() => {
                      clearDownload();
                      void pressed.press("next", () => model.nextVolume());
                    }}
                  >
                    {part.finalVolume ? "Verify final inventory" : "Prepare next volume"}
                  </Button>
                </div>
              )}
            </Show>
            <Show when={model.complete}>
              {(manifest) => (
                <div class="flex flex-col gap-3">
                  <p role="status" class="text-sm">
                    Verified export: {manifest.totalCount} messages · {manifest.volumeCount}{" "}
                    volumes. Keep manifest.json with every ZIP volume.
                  </p>
                  <Button
                    disabled={disabled.value}
                    onClick={() => save(model.downloadManifest(), "application/json")}
                  >
                    Download manifest.json
                  </Button>
                  <p class="text-sm text-muted">
                    Use Restore portable archive to verify the saved files locally. Selection does
                    not upload or restore anything.
                  </p>
                </div>
              )}
            </Show>
          </section>
        </Card>
      </Show>
      <Show when={() => model.mode.value === "restore"}>
        <Card>
          <section aria-label="Portable restore selection" class="flex min-w-0 flex-col gap-4">
            <h2 class="font-semibold">1. Select and verify the complete archive</h2>
            <label class="flex flex-col gap-1 text-sm">
              Restore destination
              <select
                aria-label="Restore destination"
                class={field}
                value={model.mailboxId.value}
                disabled={disabled.value || !!model.intent.value}
                onChange={(event) => {
                  model.mailboxId.value = event.currentTarget.value;
                }}
              >
                <option value="">Choose an inbox</option>
                <For each={model.mailboxes}>
                  {(box) => <option value={box.id}>{box.address}</option>}
                </For>
              </select>
            </label>
            <label class="flex flex-col gap-1 text-sm">
              Restore name
              <input
                aria-label="Restore name"
                class={field}
                maxLength={200}
                value={model.name.value}
                disabled={disabled.value || !!model.intent.value}
                onInput={(event) => {
                  model.name.value = event.currentTarget.value;
                }}
              />
            </label>
            <label class="flex flex-col gap-1 text-sm">
              Portable archive folder
              <input
                aria-label="Portable archive folder"
                class={field}
                ref={folder}
                type="file"
                multiple
                {...{ webkitdirectory: true }}
                disabled={disabled.value || !supported}
                onChange={choose}
              />
            </label>
            <label class="flex flex-col gap-1 text-sm">
              Manifest and ZIP volumes
              <input
                aria-label="Manifest and ZIP volumes"
                class={field}
                ref={files}
                type="file"
                multiple
                accept=".json,.zip"
                disabled={disabled.value || !supported}
                onChange={choose}
              />
            </label>
            <p class="text-sm text-muted">
              Select manifest.json and every ZIP volume from one export. Verification checks the
              entire archive locally before approval. Missing, extra, changed or corrupt files
              refuse the review.
            </p>
            <Show when={model.pending}>
              <p role="status" class="text-sm">
                Refresh the unconfirmed restore in this tab before starting another.
              </p>
            </Show>
            <Show when={model.intent}>
              {(request) => <p class="break-all text-sm text-muted">Restore ID: {request.id}</p>}
            </Show>
            <div class="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                disabled={disabled.value || !model.intent.value}
                busy={pressed.busy("refresh", model.busy.value)}
                onClick={() => void pressed.press("refresh", () => model.refresh())}
              >
                Refresh restore
              </Button>
              <Button
                variant="ghost"
                disabled={disabled.value || model.pending.value || !model.recoveryReady.value}
                onClick={() => model.newRestore()}
              >
                New restore
              </Button>
            </div>
            <p class="text-sm text-muted">
              Stopping clears local files and approval. A server operation may finish; its record
              stays available. A refresh reads progress and never resumes writes automatically.
            </p>
          </section>
        </Card>
        <Show when={model.root}>
          {(archive) => (
            <Card>
              <section aria-label="Portable restore review" class="flex min-w-0 flex-col gap-4">
                <h2 class="font-semibold">2. Review restored messages and settings</h2>
                <p class="break-words text-sm">
                  Source mailbox: {archive.mailbox.address} · {archive.totalCount} messages ·{" "}
                  {archive.volumeCount} volumes · {archive.logicalBytes.toLocaleString()} logical
                  bytes.
                </p>
                <p class="text-sm text-muted">
                  Folders, categories, files, read/star flags, reply links and preserved source
                  evidence follow the archive. Drafts stay unsent; uncertain outgoing states stay
                  locked for review. Existing matching copies keep later destination edits. Restore
                  never sends mail or runs forwarding or Notion actions.
                </p>
                <ul
                  aria-label="Portable message preview"
                  class="divide-y divide-line border-y border-line"
                >
                  <For each={() => model.preview.value?.entries ?? []}>
                    {(entry) => (
                      <li class="flex min-w-0 flex-col gap-2 py-3 text-sm">
                        <strong class="break-words">
                          {entry.ordinal + 1}. {entry.subject || "(no subject)"}
                          {entry.subjectShortened
                            ? " — shortened preview; download full details"
                            : ""}
                        </strong>
                        <p>
                          {entry.folder} · {entry.receivedAt}
                          {entry.receivedAtNormalized
                            ? " — preview date normalized; original is in full details"
                            : ""}
                        </p>
                        <p>
                          {entry.unread ? "Unread" : "Read"} ·{" "}
                          {entry.starred ? "Starred" : "Not starred"} · {entry.attachments} files ·{" "}
                          {entry.hasSourceEvidence
                            ? "Preserved source evidence"
                            : "No source evidence"}
                        </p>
                        <div class="flex flex-wrap gap-2">
                          <Button
                            variant="ghost"
                            disabled={disabled.value}
                            busy={pressed.busy(`details:${entry.ordinal}`, model.busy.value)}
                            onClick={() =>
                              void pressed.press(`details:${entry.ordinal}`, () =>
                                details(entry.ordinal),
                              )
                            }
                          >
                            Download full details {entry.ordinal + 1}
                          </Button>
                          <Show when={() => entry.hasSourceEvidence}>
                            <Button
                              variant="ghost"
                              disabled={disabled.value}
                              busy={pressed.busy(`source:${entry.ordinal}`, model.busy.value)}
                              onClick={() =>
                                void pressed.press(`source:${entry.ordinal}`, () =>
                                  details(entry.ordinal, true),
                                )
                              }
                            >
                              Download preserved source text {entry.ordinal + 1}
                            </Button>
                          </Show>
                        </div>
                      </li>
                    )}
                  </For>
                </ul>
                <p class="text-xs text-muted">
                  Details downloads preserve the full message/file fields. Preserved source text
                  downloads use UTF-16LE to retain exact code units; open them with that text
                  encoding.
                </p>
                <div class="flex flex-wrap gap-2">
                  <Button
                    variant="ghost"
                    disabled={disabled.value}
                    busy={pressed.busy("preview-first", model.busy.value)}
                    onClick={() => void pressed.press("preview-first", () => model.previewPage())}
                  >
                    First archive messages
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={disabled.value || !model.preview.value?.nextCursor}
                    busy={pressed.busy("preview-next", model.busy.value)}
                    onClick={() =>
                      void pressed.press("preview-next", () => model.previewPage(true))
                    }
                  >
                    Next archive messages
                  </Button>
                </div>
                <label class="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={model.approved.value}
                    disabled={
                      disabled.value ||
                      model.needsRefresh.value ||
                      model.report.value?.job.state === "complete"
                    }
                    onChange={(event) => {
                      model.approved.value = event.currentTarget.checked;
                    }}
                  />
                  I reviewed this archive, the destination, restored folders, flags and retained
                  drafts.
                </label>
                <Button
                  disabled={!model.canRestore.value}
                  busy={pressed.busy("restore", model.busy.value)}
                  onClick={() => void pressed.press("restore", () => model.restore())}
                >
                  {model.intent.value ? "Resume reviewed restore" : "Restore reviewed archive"}
                </Button>
              </section>
            </Card>
          )}
        </Show>
        <Show when={model.report}>
          {(result) => (
            <Card>
              <section aria-label="Portable restore report" class="flex min-w-0 flex-col gap-4">
                <h2 class="font-semibold">3. Review durable restore outcomes</h2>
                <p role="status" class="text-sm">
                  {result.counts.imported ?? 0} imported · {result.counts.duplicate ?? 0} duplicate
                  · {result.counts.rejected ?? 0} rejected · {result.counts.failed ?? 0} failed ·{" "}
                  {result.counts.pending ?? 0} pending · {result.counts.unavailable ?? 0}{" "}
                  unavailable
                </p>
                <p class="text-sm text-muted">
                  Registered records: {result.counts.registered ?? 0} / {result.job.expectedCount}.
                  Finalized records: {result.finalization.processed} / {result.finalization.total}.
                </p>
                <p class="text-sm text-muted">
                  {result.reconciled
                    ? "Every message is accounted for."
                    : "Some messages aren't accounted for yet. Keep the original archive and review this restore."}
                </p>
                <ul
                  aria-label="Portable restore outcomes"
                  class="divide-y divide-line border-y border-line"
                >
                  <For each={() => result.entries}>
                    {(entry) => (
                      <li class="break-words py-3 text-sm">
                        {entry.filename} · {entry.state}
                        {entry.reason ? ` · ${entry.reason}` : ""}
                      </li>
                    )}
                  </For>
                </ul>
                <div class="flex flex-wrap gap-2">
                  <Button
                    variant="ghost"
                    disabled={disabled.value}
                    busy={pressed.busy("report-first", model.busy.value)}
                    onClick={() => void pressed.press("report-first", () => model.reportPage())}
                  >
                    First restore outcomes
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={disabled.value || !result.nextCursor}
                    busy={pressed.busy("report-next", model.busy.value)}
                    onClick={() => void pressed.press("report-next", () => model.reportPage(true))}
                  >
                    Next restore outcomes
                  </Button>
                </div>
              </section>
            </Card>
          )}
        </Show>
        <Card>
          <section aria-label="Retained portable restores" class="flex flex-col gap-3">
            <h2 class="font-semibold">Reopen a retained portable restore</h2>
            <p class="text-sm text-muted">
              Older import formats are skipped. A page may have no portable restores; continue when
              another page is available. Opening a restore only reads progress.
            </p>
            <ul>
              <For each={model.journals}>
                {(request) => (
                  <li class="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                    <span class="break-words">
                      {request.name} · {request.expectedCount} messages
                    </span>
                    <Button
                      variant="secondary"
                      disabled={disabled.value}
                      busy={pressed.busy(`open:${request.id}`, model.busy.value)}
                      onClick={() =>
                        void pressed.press(`open:${request.id}`, () => model.open(request.id))
                      }
                    >
                      Open {request.name}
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
                onClick={() => void pressed.press("load", () => model.load())}
              >
                Refresh restores
              </Button>
              <Button
                variant="secondary"
                disabled={disabled.value || !model.nextJournal.value}
                busy={pressed.busy("load-next", model.busy.value)}
                onClick={() =>
                  void pressed.press("load-next", () => model.load(model.nextJournal.peek()!))
                }
              >
                Next restores
              </Button>
            </div>
          </section>
        </Card>
      </Show>
      <Card>
        <section aria-label="Local portable archive storage" class="flex flex-col gap-3">
          <h2 class="font-semibold">Local archive storage</h2>
          <p class="text-sm text-muted">
            Abandoned registered temporary indexes can be removed without deleting originals,
            private recovery references or server records. Active tabs remain protected.
          </p>
          <Show when={cleanup.summary}>
            {(summary) => (
              <p role="status" class="text-sm">
                Local archive cleanup: {summary.removed} removed · {summary.inUse} in use ·{" "}
                {summary.kept} untouched · {summary.failed} need retry.
              </p>
            )}
          </Show>
          <Show when={cleanup.error}>{(message) => <Alert>{message}</Alert>}</Show>
          <div class="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={cleanup.busy.value || !cleanup.supported.value}
              busy={cleanupPressed.busy("cleanup", cleanup.busy.value)}
              onClick={() => void cleanupPressed.press("cleanup", () => cleanup.cleanup())}
            >
              Check abandoned archive indexes
            </Button>
            <Button
              variant="ghost"
              disabled={cleanup.busy.value || !cleanup.page.value?.nextCursor}
              busy={cleanupPressed.busy("cleanup-next", cleanup.busy.value)}
              onClick={() => void cleanupPressed.press("cleanup-next", () => cleanup.cleanup(true))}
            >
              Continue archive cleanup
            </Button>
          </div>
        </section>
      </Card>
    </div>
  );
}
