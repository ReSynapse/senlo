import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useRef } from "preact/hooks";
import type { TargetedEvent } from "preact";
import { errorMessage } from "../../core/api/client.ts";
import { downloadOriginalMessage } from "../../core/contracts/mail-transfer.ts";
import type { ArchiveFile } from "../../core/mail-archive.ts";
import { MailTransferModel } from "../../core/models/mail-transfer.ts";
import { formatStorageBytes } from "../../core/contracts/service-policy.ts";
import { Alert, Notice } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { MailExport } from "../components/MailExport.tsx";
import { useServices } from "../services.ts";
import { useRefreshOnReturn } from "../lib/use-refresh-on-return.ts";
import { usePressed } from "../lib/pressed.ts";
import { archiveFile, browserInflate, droppedFiles } from "../provider-files.ts";
import { ImportGuide, PROVIDER_ACCEPT, PROVIDERS } from "./mail/ImportGuide.tsx";

const field = "w-full rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink";
const folderNames: Record<string, string> = {
  inbox: "Inbox",
  sent: "Sent",
  drafts: "Drafts",
  // Archive is retired (ADR 0250): such mail lands in its original folder, read.
  archive: "Inbox (read)",
  spam: "Spam",
  trash: "Trash",
};
/** Uploads share the 20-requests-a-minute transfer limit (one request per message). */
const IMPORT_MESSAGES_PER_MINUTE = 20;
const issueNames: Record<string, string> = {
  missing_content: "Missing message content",
  encrypted_source: "Encrypted source cannot be imported",
  unsupported_format: "Unsupported source format",
  invalid_metadata: "Missing or invalid source metadata",
  too_large: "Message exceeds the 32 MiB import limit",
};
function saveFile(bytes: BlobPart, filename: string, type: string) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function digest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Browser files stay in ephemeral plan closures; private contents never enter storage. */
export function MailTransfer() {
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
  const model = useModel(
    () => new MailTransferModel(api, context, digest, () => crypto.randomUUID(), browserInflate),
  );
  const previewPage = useSignal(0),
    ignoredPage = useSignal(0),
    reportPage = useSignal(0),
    downloadBusy = useSignal(false),
    downloadError = useSignal<string | null>(null),
    dragging = useSignal(false);
  const folderInput = useRef<HTMLInputElement>(null),
    fileInput = useRef<HTMLInputElement>(null);
  const transfer = useRef(new AbortController());
  const pressed = usePressed(),
    downloading = useSignal<string | null>(null);
  const reportIdentity = useComputed(() => model.report.value?.job.id ?? null);
  useSignalEffect(() => {
    void context.value;
    transfer.current.abort();
    transfer.current = new AbortController();
    downloadBusy.value = false;
    downloadError.value = null;
    if (folderInput.current) folderInput.current.value = "";
    if (fileInput.current) fileInput.current.value = "";
    return () => transfer.current.abort();
  });
  useSignalEffect(() => {
    void model.plan.value;
    previewPage.value = 0;
    ignoredPage.value = 0;
  });
  useSignalEffect(() => {
    void reportIdentity.value;
    reportPage.value = 0;
  });
  const disabled = useComputed(() => !context.value || model.busy.value || model.loading.value);
  const locked = useComputed(() => disabled.value || Boolean(model.pendingJobId.value));
  // Saved imports reload on return only while no archive or job is open.
  useRefreshOnReturn(
    () => model.loadJobs(),
    () =>
      !disabled.peek() && !model.plan.peek() && !model.pendingJobId.peek() && !model.report.peek(),
  );
  const previewEntries = useComputed(
    () =>
      model.plan.value?.entries.slice(previewPage.value * 50, (previewPage.value + 1) * 50) ?? [],
  );
  const ignoredFiles = useComputed(
    () =>
      model.plan.value?.unrecognizedFiles.slice(
        ignoredPage.value * 50,
        (ignoredPage.value + 1) * 50,
      ) ?? [],
  );
  const folderSummary = useComputed(() =>
    Object.entries(model.folderCounts.value)
      .map(([folder, count]) => `${folderNames[folder] ?? folder} ${count.toLocaleString()}`)
      .join(" · "),
  );
  const overQuota = useComputed(() => {
    const space = model.space.value,
      needed = model.plannedBytes.value;
    return Boolean(space && needed > space.quotaBytes - space.usedBytes);
  });
  const spaceSummary = useComputed(() => {
    const space = model.space.value,
      needed = formatStorageBytes(model.plannedBytes.value),
      over = overQuota.value;
    if (!space) return null;
    const free = formatStorageBytes(Math.max(0, space.quotaBytes - space.usedBytes));
    return over
      ? `This needs about ${needed}, and ${free} is free. Import fewer labels or folders now and the rest later, or resume after making room.`
      : `Needs about ${needed} of ${free} free.`;
  });
  const paceSummary = useComputed(() => {
    const minutes = Math.ceil(model.readyCount.value / IMPORT_MESSAGES_PER_MINUTE);
    return minutes > 5
      ? `This takes about ${minutes >= 120 ? `${Math.round(minutes / 60)} hours` : `${minutes} minutes`}; keep this tab open. You can stop and resume.`
      : "";
  });
  const reportEntries = useComputed(
    () =>
      model.report.value?.entries.slice(reportPage.value * 50, (reportPage.value + 1) * 50) ?? [],
  );

  function choose(event: TargetedEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const selected: ArchiveFile[] = Array.from(input.files ?? [], (file) => archiveFile(file));
    input.value = "";
    if (selected.length) void model.inspect(selected);
  }
  async function drop(event: DragEvent) {
    event.preventDefault();
    dragging.value = false;
    if (disabled.peek() || !event.dataTransfer) return;
    const selected = await droppedFiles(event.dataTransfer);
    if (selected.length) void model.inspect(selected);
  }
  async function downloadOriginal(id: string) {
    if (!context.peek() || downloadBusy.peek()) return;
    const key = context.peek(),
      request = transfer.current;
    const current = () =>
      key === context.peek() && request === transfer.current && !request.signal.aborted;
    downloadBusy.value = true;
    downloading.value = id;
    downloadError.value = null;
    try {
      const bytes = await api.call(downloadOriginalMessage, {
        params: { id },
        signal: request.signal,
      });
      if (current())
        saveFile(new Uint8Array(bytes), `message-${id}.eml`, "application/octet-stream");
    } catch (caught) {
      if (current()) downloadError.value = errorMessage(caught);
    } finally {
      if (current()) downloadBusy.value = false;
    }
  }
  async function downloadReport() {
    const key = context.peek();
    const text = await model.reportFile();
    if (key && key === context.peek() && text)
      saveFile(text, `import-${model.pendingJobId.peek()}.json`, "application/json");
  }
  return (
    <div class="flex min-w-0 flex-col gap-6">
      <PageHeader
        title="Import / export"
        description="Bring your mail from Gmail, Outlook, Apple Mail, Proton and others, or take it with you."
      />
      <Show when={() => !context.value}>
        <p role="status" class="text-sm text-muted">
          Import / export isn't available for this account right now.
        </p>
      </Show>
      <Show when={context}>
        <p class="text-sm text-muted">
          Keep your old mailbox and export until the report says Complete. Imports never send mail
          or run forwarding rules.
        </p>
        <Show when={model.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={downloadError}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={model.notice}>{(message) => <Notice>{message}</Notice>}</Show>
        <Show when={model.progress}>
          {(message) => (
            <p role="status" class="text-sm text-muted">
              {message}
            </p>
          )}
        </Show>
        <section aria-label="Where is your mail now?" class="flex flex-col gap-3">
          <h2 class="font-semibold">Where is your mail now?</h2>
          <div class="flex flex-wrap gap-2" role="group" aria-label="Mail provider">
            {PROVIDERS.map((item) => (
              <Button
                key={item.id}
                variant={model.provider.value === item.id ? "primary" : "secondary"}
                aria-pressed={model.provider.value === item.id}
                disabled={locked.value}
                onClick={() => model.chooseProvider(item.id)}
              >
                {item.label}
              </Button>
            ))}
          </div>
        </section>
        <Show when={model.provider}>
          {(provider) => (
            <Card>
              <section
                aria-label="Archive selection"
                class="flex flex-col gap-4"
                onDragOver={(e) => {
                  if (disabled.peek()) return;
                  e.preventDefault();
                  dragging.value = true;
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                    dragging.value = false;
                }}
                onDrop={(e) => void drop(e)}
              >
                <ImportGuide provider={provider} />
                <div class="grid gap-4 sm:grid-cols-2">
                  <Show when={() => provider === "other"}>
                    <label class="flex flex-col gap-1.5 text-sm font-medium">
                      Archive format
                      <select
                        aria-label="Archive format"
                        class="field-select w-full font-normal"
                        value={model.source.value}
                        disabled={locked.value}
                        onChange={(e) => {
                          model.clearPreview();
                          model.source.value = e.currentTarget.value as typeof model.source.value;
                        }}
                      >
                        <option value="mbox">MBOX mailbox</option>
                        <option value="eml">EML messages</option>
                        <option value="portable">
                          ReSynapse Mail backup — manifest.json + ZIP files
                        </option>
                      </select>
                    </label>
                  </Show>
                  <label class="flex flex-col gap-1.5 text-sm font-medium">
                    Destination inbox
                    <select
                      aria-label="Destination inbox"
                      class="field-select w-full font-normal"
                      value={model.mailboxId.value}
                      disabled={locked.value}
                      onChange={(e) => {
                        model.approved.value = false;
                        model.mailboxId.value = e.currentTarget.value;
                      }}
                    >
                      <option value="">Choose an inbox</option>
                      {model.mailboxes.value.map((box) => (
                        <option key={box.id} value={box.id}>
                          {box.address}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label class="flex flex-col gap-1.5 text-sm font-medium">
                    Import name
                    <input
                      aria-label="Import name"
                      class={field}
                      value={model.name.value}
                      maxLength={200}
                      disabled={locked.value}
                      onInput={(e) => {
                        model.approved.value = false;
                        model.name.value = e.currentTarget.value;
                      }}
                    />
                  </label>
                  <Show when={() => provider === "other" && model.source.value === "mbox"}>
                    <label class="flex flex-col gap-1.5 text-sm font-medium">
                      MBOX dialect
                      <select
                        aria-label="MBOX dialect"
                        class="field-select w-full font-normal"
                        value={model.mboxDialect.value}
                        disabled={locked.value}
                        onChange={(e) => {
                          model.clearPreview();
                          model.mboxDialect.value = e.currentTarget.value as "mboxrd" | "mboxo";
                        }}
                      >
                        <option value="mboxrd">mboxrd — most apps</option>
                        <option value="mboxo">mboxo — Thunderbird and older apps</option>
                      </select>
                    </label>
                  </Show>
                </div>
                <Show when={() => provider === "other" && model.source.value === "portable"}>
                  <p class="text-sm text-muted">
                    Choose the final manifest.json and every ZIP from the same ReSynapse Mail
                    backup. Everything is checked before you approve the restore.
                  </p>
                </Show>
                <div
                  class={`-m-2 flex flex-wrap gap-2 rounded-control border border-dashed p-2 ${dragging.value ? "border-accent bg-selection" : "border-transparent"}`}
                >
                  <div class="file-picker">
                    <label class="secondary-button">
                      <input
                        ref={folderInput}
                        type="file"
                        aria-label="Archive folder"
                        multiple
                        {...{ webkitdirectory: true }}
                        disabled={disabled.value}
                        onChange={choose}
                      />
                      Choose a folder
                    </label>
                  </div>
                  <Show when={() => model.source.value !== "proton"}>
                    <div class="file-picker">
                      <label class="secondary-button">
                        <input
                          ref={fileInput}
                          type="file"
                          aria-label={
                            model.source.value === "portable" ? "Backup files" : "Message files"
                          }
                          multiple
                          accept={
                            model.source.value === "portable"
                              ? ".zip,.json"
                              : PROVIDER_ACCEPT[provider] || undefined
                          }
                          disabled={disabled.value}
                          onChange={choose}
                        />
                        {model.source.value === "portable" ? "Choose backup files" : "Choose files"}
                      </label>
                    </div>
                  </Show>
                </div>
                <p class="text-xs text-muted">Or drop files and folders onto this card.</p>
                <div class="flex flex-wrap gap-2">
                  <Show when={model.busy}>
                    <Button variant="secondary" onClick={() => model.stop()}>
                      Stop reading files
                    </Button>
                  </Show>
                  <Button
                    variant="ghost"
                    disabled={disabled.value}
                    onClick={() => model.clearPreview()}
                  >
                    Start over
                  </Button>
                </div>
              </section>
            </Card>
          )}
        </Show>
        <Show when={model.plan}>
          {(plan) => (
            <Card>
              <section aria-label="Import preview" class="flex flex-col gap-4">
                <h2 class="font-semibold">Review the import</h2>
                <p class="text-sm">
                  {plan.entries.length} source items · {model.readyCount.value} ready ·{" "}
                  {plan.entries.length - model.readyCount.value} rejected ·{" "}
                  {plan.unrecognizedFiles.length} unrecognized files
                </p>
                <p class="text-sm text-muted">{folderSummary.value}</p>
                <Show when={spaceSummary}>
                  {(text) => (
                    <p
                      class={`text-sm ${overQuota.value ? "font-medium text-danger" : "text-muted"}`}
                    >
                      {text}
                    </p>
                  )}
                </Show>
                <p class="text-sm text-muted">
                  Original messages, dates, labels and attachments are kept. {paceSummary.value}
                </p>
                <For each={() => plan.warnings}>
                  {(warning) => <p class="text-sm">{warning}</p>}
                </For>
                <Show when={() => plan.unrecognizedFiles.length > 0}>
                  <section aria-label="Unrecognized archive files" class="flex flex-col gap-2">
                    <h3 class="text-sm font-semibold">
                      Unrecognized files will not become messages
                    </h3>
                    <ul class="list-inside list-disc text-sm text-muted">
                      <For each={ignoredFiles}>{(path) => <li class="break-all">{path}</li>}</For>
                    </ul>
                    <Pager
                      label="unrecognized files"
                      page={ignoredPage.value}
                      total={plan.unrecognizedFiles.length}
                      change={(page) => (ignoredPage.value = page)}
                    />
                  </section>
                </Show>
                <ol
                  class="divide-y divide-line border-y border-line"
                  aria-label="Source item preview"
                >
                  <For each={previewEntries} getKey={(item) => item.input.sourceKey}>
                    {(item) => (
                      <li class="flex flex-col gap-1 py-3 text-sm">
                        <strong class="break-all">{item.input.filename}</strong>
                        <p>
                          {item.issue ? issueNames[item.issue] : "Ready"} · Destination:{" "}
                          {item.input.folder} · {item.input.receivedAt}
                        </p>
                        <p class="break-words text-muted">
                          {item.input.unread ? "Unread" : "Read"}
                          {item.input.starred ? " · Starred" : ""} · Source labels:{" "}
                          {item.input.labels.join(", ") || "None"} ·{" "}
                          {item.input.size.toLocaleString()} bytes
                        </p>
                        <For each={() => item.notes}>
                          {(note) => <p class="text-muted">{note}</p>}
                        </For>
                      </li>
                    )}
                  </For>
                </ol>
                <Pager
                  label="source items"
                  page={previewPage.value}
                  total={plan.entries.length}
                  change={(page) => (previewPage.value = page)}
                />
                <label class="flex items-start gap-3 text-sm">
                  <input
                    type="checkbox"
                    checked={model.approved.value}
                    disabled={disabled.value}
                    onChange={(e) => (model.approved.value = e.currentTarget.checked)}
                    class="mt-1"
                  />
                  <span>
                    I reviewed the destination, folder mappings, date fallbacks, rejected items and
                    unrecognized files. Import the ready messages and record all rejected items in
                    the report.
                  </span>
                </label>
                <Button
                  disabled={!model.canImport.value}
                  busy={pressed.busy("run", model.busy.value)}
                  onClick={() => void pressed.press("run", () => model.run())}
                >
                  {model.pendingJobId.value ? "Resume reviewed import" : "Start reviewed import"}
                </Button>
              </section>
            </Card>
          )}
        </Show>
        <Show when={model.pendingJobId}>
          <div class="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={disabled.value}
              busy={pressed.busy("review", model.busy.value)}
              onClick={() => void pressed.press("review", () => model.review())}
            >
              Refresh import report
            </Button>
            <Button
              variant="secondary"
              disabled={disabled.value}
              busy={pressed.busy("report", model.busy.value)}
              onClick={() => void pressed.press("report", () => downloadReport())}
            >
              Download report
            </Button>
          </div>
        </Show>
        <Show when={model.report}>
          {(report) => (
            <Card>
              <section aria-label="Import report" class="flex flex-col gap-4">
                <h2 class="font-semibold">
                  {report.job.name} — {report.reconciled ? "Complete" : "Needs attention"}
                </h2>
                <p class="text-sm">
                  Expected: {report.job.expectedCount} · Registered: {report.counts.registered ?? 0}{" "}
                  · Imported: {report.counts.imported ?? 0} · Duplicate:{" "}
                  {report.counts.duplicate ?? 0} · Rejected: {report.counts.rejected ?? 0} · Failed:{" "}
                  {report.counts.failed ?? 0} · Pending:{" "}
                  {(report.counts.pending ?? 0) + (report.counts.importing ?? 0)} · Not recorded:{" "}
                  {Math.max(0, report.job.expectedCount - (report.counts.registered ?? 0))} ·
                  Unavailable imported messages: {report.counts.unavailable ?? 0}
                </p>
                <Show when={() => !report.reconciled}>
                  <p class="text-sm text-muted">
                    Keep the original archive and your old mailbox until every item is imported or
                    already here.
                  </p>
                </Show>
                <ol
                  aria-label="Import result items"
                  class="divide-y divide-line border-y border-line"
                >
                  <For each={reportEntries} getKey={(item) => item.id}>
                    {(item) => (
                      <li class="flex flex-col items-start gap-2 py-3 text-sm">
                        <strong class="break-all">{item.filename}</strong>
                        <p class="break-words">
                          {item.state}
                          {item.reason ? ` · ${issueNames[item.reason] ?? item.reason}` : ""} ·{" "}
                          {item.folder}
                        </p>
                        <Show when={() => Boolean(item.mailId)}>
                          <Button
                            variant="ghost"
                            disabled={downloadBusy.value}
                            busy={downloadBusy.value && downloading.value === item.mailId}
                            onClick={() => void downloadOriginal(item.mailId!)}
                            aria-label={`Download original ${item.filename}`}
                          >
                            Download original EML
                          </Button>
                        </Show>
                      </li>
                    )}
                  </For>
                </ol>
                <Pager
                  label="loaded report items"
                  page={reportPage.value}
                  total={report.entries.length}
                  change={(page) => (reportPage.value = page)}
                />
                <Show when={() => Boolean(report.nextCursor)}>
                  <Button
                    variant="secondary"
                    disabled={disabled.value}
                    busy={pressed.busy("more-report", model.busy.value)}
                    onClick={() => void pressed.press("more-report", () => model.moreReport())}
                  >
                    Load more report items
                  </Button>
                </Show>
              </section>
            </Card>
          )}
        </Show>
        <section aria-label="Saved imports" class="flex flex-col gap-3">
          <h2 class="font-semibold">Saved imports</h2>
          <Show when={() => model.jobs.value.length > 0}>
            <p class="text-sm text-muted">
              To resume, open an import and choose the same files again. Messages already imported
              are skipped.
            </p>
          </Show>
          <Show when={() => !model.jobs.value.length}>
            <p class="text-sm text-muted">
              {model.loading.value
                ? "Loading imports…"
                : model.error.value
                  ? "Saved imports didn't load."
                  : "No saved imports."}
            </p>
            <Show when={() => !model.loading.value && model.error.value}>
              <div>
                <Button
                  variant="secondary"
                  disabled={disabled.value}
                  onClick={() => void model.loadJobs()}
                >
                  Try again
                </Button>
              </div>
            </Show>
          </Show>
          <ul class="divide-y divide-line rounded-card border border-line empty:hidden">
            <For each={model.jobs} getKey={(job) => job.id}>
              {(job) => (
                <li class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm">
                  <div class="min-w-0">
                    <strong class="break-words">{job.name}</strong>
                    <p class="text-muted">
                      {job.source} · {job.expectedCount} source items · {job.state}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    disabled={disabled.value}
                    busy={pressed.busy(`open:${job.id}`, model.busy.value)}
                    onClick={() => void pressed.press(`open:${job.id}`, () => model.resume(job.id))}
                    aria-label={`Open import ${job.name}`}
                  >
                    Open import
                  </Button>
                </li>
              )}
            </For>
          </ul>
          <Show when={model.nextCursor}>
            <Button
              variant="secondary"
              disabled={disabled.value}
              busy={pressed.busy("more-jobs", model.loading.value)}
              onClick={() => void pressed.press("more-jobs", () => model.loadJobs(true))}
            >
              Load more imports
            </Button>
          </Show>
        </section>
        <MailExport workspace={context} />
      </Show>
      {/* Development-only review pages; production never shows them. */}
      {import.meta.env.DEV && (
        <section aria-label="Local previews" class="flex flex-col gap-2 border-t border-line pt-4">
          <h2 class="text-sm font-medium text-muted">Local previews</h2>
          <a class="text-sm underline" href="/app/mail-transfer/preview">
            Review a large archive — local preview
          </a>
          <a class="text-sm underline" href="/app/mail-transfer/mapping-preview">
            Review custom import mappings — local preview
          </a>
          <a class="text-sm underline" href="/app/mail-transfer/portable-preview">
            Export and restore portable v2 archives — local preview
          </a>
          <a class="text-sm underline" href="/app/mail-transfer/source-archive-preview">
            Export and review original source archives — local preview
          </a>
        </section>
      )}
    </div>
  );
}

function Pager({
  label,
  page,
  total,
  change,
}: {
  label: string;
  page: number;
  total: number;
  change(page: number): void;
}) {
  return total > 50 ? (
    <nav aria-label={`${label} pages`} class="flex flex-wrap items-center gap-3 text-sm">
      <Button
        variant="secondary"
        disabled={page === 0}
        aria-label={`Previous ${label}`}
        onClick={() => change(page - 1)}
      >
        Previous
      </Button>
      <span>
        {page * 50 + 1}–{Math.min((page + 1) * 50, total)} of {total}
      </span>
      <Button
        variant="secondary"
        disabled={(page + 1) * 50 >= total}
        aria-label={`Next ${label}`}
        onClick={() => change(page + 1)}
      >
        Next
      </Button>
    </nav>
  ) : null;
}
