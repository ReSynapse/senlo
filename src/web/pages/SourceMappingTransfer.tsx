import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useRef } from "preact/hooks";
import type { TargetedEvent } from "preact";
import type { ReadonlySignal, Signal } from "@preact/signals-core";
import { SourceTransferModel } from "../../core/models/source-transfer.ts";
import {
  SourceMappingJourneyModel,
  sourceMappingSelectorLabel,
  sourceMappingRuleActions,
} from "../../core/models/source-mapping-journey.ts";
import type { ImportMappingDestinationAuthority } from "../../core/import-mapping-destinations.ts";
import { sourceFolderSchema } from "../../core/contracts/mail.ts";
import { bindImportMappingSourceRoot } from "../../core/import-mapping-source.ts";
import { encodeArchiveMetadata } from "../../core/archive-metadata.ts";
import { hashImportMappingRoot } from "../../core/import-mapping-manifest.ts";
import { browserArchiveFiles } from "../archive-files.ts";
import { createManagedBrowserArchiveStore } from "../archive-review-storage.ts";
import { sourceImportRecovery } from "../lib/source-import-recovery.ts";
import {
  createBrowserImportMappingDraftStorage,
  type BrowserImportMappingDraftStorage,
} from "../lib/import-mapping-draft.ts";
import { useServices } from "../services.ts";
import { Alert, Notice } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { usePressed } from "../lib/pressed.ts";

type Pressed = ReturnType<typeof usePressed>;

const field =
  "min-h-11 min-w-0 w-full rounded-control border border-line bg-surface px-3 py-2 text-base text-ink";
/** Separate development route: the legacy and portable previews retain their behavior. */
export function SourceMappingTransfer() {
  const { session, organizations } = useServices();
  const authority = useComputed<ImportMappingDestinationAuthority | null>(() => {
    const user = session.user.value,
      organizationId = organizations.activeId.value;
    return session.status.value === "signed-in" &&
      !session.pending.value &&
      organizations.status.value === "ready" &&
      !organizations.switching.value &&
      organizations.canManage.value &&
      user &&
      organizationId
      ? {
          scope: JSON.stringify([user.id, organizationId]),
          key: JSON.stringify([user.id, organizationId, organizations.myRole.value]),
          organizationId,
          canManage: true,
        }
      : null;
  });
  const storage = useSignal<BrowserImportMappingDraftStorage | null>(null),
    storageError = useSignal<string | null>(null),
    retry = useSignal(0);
  useSignalEffect(() => {
    const owner = authority.value;
    void retry.value;
    const controller = new AbortController();
    let opened: BrowserImportMappingDraftStorage | null = null;
    storage.value = null;
    storageError.value = null;
    if (owner)
      void createBrowserImportMappingDraftStorage({ signal: controller.signal })
        .then(async (value) => {
          if (controller.signal.aborted) {
            await value.close();
            return;
          }
          opened = value;
          storage.value = value;
        })
        .catch(() => {
          if (!controller.signal.aborted)
            storageError.value =
              "Private import choices could not be opened. Existing records have been kept. Retry storage before continuing.";
        });
    return () => {
      controller.abort();
      if (opened) void opened.close().catch(() => undefined);
    };
  });
  return (
    <div class="flex min-w-0 flex-col gap-6">
      <PageHeader
        title="Review custom import mappings"
        description="Local development preview: retain originals, review ordered rules and approve a separate mail import."
      />
      <p class="text-sm text-muted">
        Keep the original archive. Full mailbox migration, portable mapping and release acceptance
        remain unfinished.{" "}
        <a class="underline" href="/app/mail-transfer/preview">
          Standard folder import
        </a>{" "}
        ·{" "}
        <a class="underline" href="/app/mail-transfer">
          Import / export
        </a>
      </p>
      <Show when={() => !authority.value}>
        <p role="status">Choose a settled workspace with an owner or admin role.</p>
      </Show>
      <Show when={storageError}>
        {(message) => (
          <Alert>
            {message}
            <Button variant="secondary" onClick={() => retry.value++}>
              Retry private storage
            </Button>
          </Alert>
        )}
      </Show>
      <Show when={storage}>
        {(value) => <ReadySourceMapping storage={value} authority={authority} />}
      </Show>
    </div>
  );
}
function ReadySourceMapping({
  storage,
  authority,
}: {
  storage: BrowserImportMappingDraftStorage;
  authority: ReadonlySignal<ImportMappingDestinationAuthority | null>;
}) {
  const { api } = useServices();
  const context = useComputed(() => authority.value?.key ?? null),
    scope = useComputed(() => authority.value?.scope ?? null);
  const createStore = (signal?: AbortSignal) =>
    createManagedBrowserArchiveStore({ scope: scope.peek()!, signal });
  const source = useModel(
    () =>
      new SourceTransferModel(api, context, createStore, () => crypto.randomUUID(), {
        store: sourceImportRecovery,
        key: scope,
      }),
  );
  const journey = useModel(
    () =>
      new SourceMappingJourneyModel(api, source, authority, {
        drafts: storage,
        pending: storage,
        publications: storage.publications,
        createStore,
        newId: () => crypto.randomUUID(),
        yield: async (signal) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          if (signal.aborted)
            throw Object.assign(new Error("Review stopped."), { name: "AbortError" });
        },
      }),
  );
  const folder = useRef<HTMLInputElement>(null);
  const pressed = usePressed();
  const locked = useComputed(() => journey.busy.value || !!source.intent.value);
  useSignalEffect(() => {
    void source.selectedPlanKey.value;
    if (!source.summary.value && folder.current) folder.current.value = "";
  });
  function choose(event: TargetedEvent<HTMLInputElement>) {
    const files = event.currentTarget.files;
    if (files?.length)
      void journey.inspectFiles(browserArchiveFiles(files, { flattenDirectory: true }));
  }
  async function downloadRecord(ordinal: number) {
    const identity = context.peek(),
      selection = source.selectedPlanKey.peek(),
      record = await journey.record(ordinal);
    if (!record || context.peek() !== identity || source.selectedPlanKey.peek() !== selection)
      return;
    const url = URL.createObjectURL(
        new Blob([JSON.stringify(record, null, 2)], { type: "application/json" }),
      ),
      link = document.createElement("a");
    link.href = url;
    link.download = `source-item-${ordinal + 1}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <>
      <Show when={source.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <Show when={journey.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <Show when={source.notice}>{(message) => <Notice>{message}</Notice>}</Show>
      <Show when={source.progress}>
        {(message) => (
          <p role="status" class="text-sm text-muted">
            {message}
          </p>
        )}
      </Show>
      <Show when={journey.progress}>
        {(message) => (
          <p role="status" class="text-sm text-muted">
            {message}
          </p>
        )}
      </Show>
      <Show when={() => !source.recoveryReady.value}>
        <Alert>
          Private source recovery is unavailable. Existing references have been kept.
          <Button disabled={journey.busy.value} onClick={() => source.reloadRecovery()}>
            Retry source recovery
          </Button>
        </Alert>
      </Show>
      <Card>
        <section aria-label="Original source retention" class="flex flex-col gap-4">
          <h2 class="font-semibold">1. Retain the originals</h2>
          <div class="grid gap-3 sm:grid-cols-2">
            <label class="flex min-w-0 flex-col gap-1 text-sm">
              Archive format
              <select
                class={field}
                aria-label="Archive format"
                disabled={locked.value}
                value={source.source.value}
                onChange={(event) =>
                  (source.source.value = event.currentTarget.value as typeof source.source.value)
                }
              >
                <option value="proton">Proton Export Tool — EML + JSON</option>
                <option value="eml">EML messages</option>
                <option value="mbox">MBOX mailbox</option>
              </select>
            </label>
            <label class="flex min-w-0 flex-col gap-1 text-sm">
              Destination inbox
              <select
                class={field}
                aria-label="Destination inbox"
                disabled={locked.value}
                value={source.mailboxId.value}
                onChange={(event) => (source.mailboxId.value = event.currentTarget.value)}
              >
                <option value="">Choose an inbox</option>
                <For each={source.mailboxes} getKey={(box) => box.id}>
                  {(box) => <option value={box.id}>{box.address}</option>}
                </For>
              </select>
            </label>
            <label class="flex min-w-0 flex-col gap-1 text-sm">
              Import name
              <input
                class={field}
                aria-label="Import name"
                maxLength={200}
                disabled={locked.value}
                value={source.name.value}
                onInput={(event) => (source.name.value = event.currentTarget.value)}
              />
            </label>
            <Show when={() => source.source.value === "mbox"}>
              <label class="flex min-w-0 flex-col gap-1 text-sm">
                MBOX dialect
                <select
                  class={field}
                  aria-label="MBOX dialect"
                  disabled={locked.value}
                  value={source.mboxDialect.value}
                  onChange={(event) =>
                    (source.mboxDialect.value = event.currentTarget.value as "mboxrd" | "mboxo")
                  }
                >
                  <option value="mboxrd">mboxrd</option>
                  <option value="mboxo">mboxo</option>
                </select>
              </label>
            </Show>
          </div>
          <p class="text-sm text-muted">
            Extract ZIPs first. Select the complete decrypted source folder. Selection only inspects
            locally; missing or unsupported messages remain visible as rejections.
          </p>
          <label class="flex min-w-0 flex-col gap-1 text-sm">
            Archive folder
            <input
              ref={folder}
              type="file"
              multiple
              {...{ webkitdirectory: true }}
              class={field}
              disabled={journey.busy.value}
              onChange={choose}
            />
          </label>
          <Show when={source.summary}>
            {(summary) => (
              <>
                <p>
                  {summary.totalCount} source items · {summary.readyCount} ready ·{" "}
                  {summary.rejectedCount} rejected · {summary.unrecognizedCount} unrecognized files
                </p>
                <ol
                  aria-label="Original source items"
                  class="divide-y divide-line border-y border-line"
                >
                  <For
                    each={() => source.preview.value?.entries ?? []}
                    getKey={(item) => item.sourceKey}
                  >
                    {(item) => (
                      <li class="min-w-0 break-all py-3 text-sm">
                        {item.ordinal + 1}. {item.filename} · {item.issue ?? "Ready"} ·{" "}
                        {item.originFolder} origin / {item.folder} ·{" "}
                        {item.unread ? "Unread" : "Read"}
                        {item.starred ? " · Starred" : ""}
                        <p class="text-muted">
                          {item.labels.map((label) => JSON.stringify(label)).join(", ") ||
                            "No source labels"}
                        </p>
                        <p>{item.receivedAt ?? "No usable date"}</p>
                        <For each={() => item.notes}>
                          {(note) => <p class="text-muted">{note}</p>}
                        </For>
                        <Show
                          when={() =>
                            item.filenameShortened || item.labelsShortened || item.notesShortened
                          }
                        >
                          <p class="text-muted">
                            Preview shortened. Download the full source record.
                          </p>
                        </Show>
                        <Button
                          variant="ghost"
                          disabled={journey.busy.value}
                          busy={pressed.busy(`record:${item.ordinal}`, journey.busy.value)}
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
                    disabled={journey.busy.value}
                    busy={pressed.busy("preview-first", journey.busy.value)}
                    onClick={() => void pressed.press("preview-first", () => journey.previewPage())}
                  >
                    First source items
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={journey.busy.value || !source.preview.value?.nextCursor}
                    busy={pressed.busy("preview-next", journey.busy.value)}
                    onClick={() =>
                      void pressed.press("preview-next", () => journey.previewPage(true))
                    }
                  >
                    Next source items
                  </Button>
                </div>
                <Show when={() => summary.unrecognizedCount > 0}>
                  <section aria-label="Unrecognized original files" class="flex flex-col gap-2">
                    <h3 class="font-medium">Unrecognized files remain as evidence</h3>
                    <ul>
                      <For
                        each={() => source.unknownFiles.value?.files ?? []}
                        getKey={(file) => file.path}
                      >
                        {(file) => (
                          <li class="break-all text-sm">
                            {JSON.stringify(file.path)} · {file.size} bytes
                          </li>
                        )}
                      </For>
                    </ul>
                    <div class="flex flex-wrap gap-2">
                      <Button
                        variant="ghost"
                        disabled={journey.busy.value}
                        busy={pressed.busy("unknown-first", journey.busy.value)}
                        onClick={() =>
                          void pressed.press("unknown-first", () => journey.unknownPage())
                        }
                      >
                        First unrecognized files
                      </Button>
                      <Button
                        variant="ghost"
                        disabled={journey.busy.value || !source.unknownFiles.value?.nextCursor}
                        busy={pressed.busy("unknown-next", journey.busy.value)}
                        onClick={() =>
                          void pressed.press("unknown-next", () => journey.unknownPage(true))
                        }
                      >
                        Next unrecognized files
                      </Button>
                    </div>
                  </section>
                </Show>
                <Check
                  label="I reviewed the destination, original files, dates and rejections for private retention."
                  checked={source.originalsApproved}
                  disabled={journey.busy.value}
                />
                <Button
                  disabled={journey.busy.value || !source.canRetainOriginals.value}
                  busy={pressed.busy("retain-originals", journey.busy.value)}
                  onClick={() =>
                    void pressed.press("retain-originals", () => journey.retainOriginals())
                  }
                >
                  Retain originals
                </Button>
              </>
            )}
          </Show>
          <p class="text-sm text-muted">
            Retention uploads original files and item evidence, including rejected and unknown
            files. It creates no mail. Original MIME, labels and metadata stay unchanged.
          </p>
          <Show when={source.job}>
            {(job) => (
              <p class="break-all text-sm">
                Source {job.id} · {job.verifiedFiles}/{job.root.sourceFileCount} files ·{" "}
                {job.items.verifiedCount}/{job.root.totalCount} item records verified.
              </p>
            )}
          </Show>
          <div class="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={journey.busy.value || !source.intent.value}
              busy={pressed.busy("refresh-source", journey.busy.value)}
              onClick={() => void pressed.press("refresh-source", () => journey.refreshSource())}
            >
              Refresh source
            </Button>
            <Button variant="ghost" onClick={() => journey.stopLocally()}>
              Stop locally / clear files
            </Button>
            <Button
              variant="ghost"
              disabled={journey.busy.value || !!source.pendingRecovery.value}
              onClick={() => source.newImport()}
            >
              New source review
            </Button>
          </div>
          <p class="text-sm text-muted">
            Stopping clears selected files and temporary indexes. Server work may finish; saved
            choices and requests remain available.
          </p>
        </section>
      </Card>
      <Card>
        <section aria-label="Retained sources" class="flex flex-col gap-3">
          <h2 class="font-semibold">Reopen a source</h2>
          <p class="text-sm text-muted">
            Opening reads only. Reselect unchanged files before editing mappings or importing.
          </p>
          <ul class="flex flex-col gap-2">
            <For each={source.journals} getKey={(job) => job.id}>
              {(job) => (
                <li class="flex min-w-0 flex-wrap items-center gap-2 text-sm">
                  <span class="min-w-0 flex-1 break-all">
                    {job.name} · {job.root.totalCount} items
                  </span>
                  <Button
                    variant="secondary"
                    disabled={journey.busy.value}
                    busy={pressed.busy(`open:${job.id}`, journey.busy.value)}
                    onClick={() =>
                      void pressed.press(`open:${job.id}`, () => journey.openSource(job.id))
                    }
                  >
                    Open {job.name}
                  </Button>
                </li>
              )}
            </For>
          </ul>
          <div class="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              disabled={journey.busy.value}
              busy={pressed.busy("sources", journey.busy.value)}
              onClick={() => void pressed.press("sources", () => source.loadJournals())}
            >
              Refresh sources
            </Button>
            <Button
              variant="ghost"
              disabled={journey.busy.value || !source.nextJournal.value}
              busy={pressed.busy("sources-next", journey.busy.value)}
              onClick={() =>
                void pressed.press("sources-next", () =>
                  source.loadJournals(source.nextJournal.peek() ?? undefined),
                )
              }
            >
              Next sources
            </Button>
          </div>
        </section>
      </Card>
      <MappingEditor journey={journey} pressed={pressed} />
      <PublicationReview journey={journey} source={source} pressed={pressed} />
    </>
  );
}
function Check({
  label,
  checked,
  disabled,
  approve,
}: {
  label: string;
  checked: Signal<boolean>;
  disabled: boolean;
  approve?: () => boolean;
}) {
  return (
    <label class="flex items-start gap-3 text-sm">
      <input
        type="checkbox"
        checked={checked.value}
        disabled={disabled}
        onChange={(event) => {
          if (event.currentTarget.checked && approve) approve();
          else checked.value = event.currentTarget.checked;
        }}
      />
      {label}
    </label>
  );
}
function MappingEditor({
  journey,
  pressed,
}: {
  journey: SourceMappingJourneyModel;
  pressed: Pressed;
}) {
  const review = journey.review;
  return (
    <Card>
      <section aria-label="Custom mapping review" class="flex flex-col gap-4">
        <h2 class="font-semibold">2. Review ordered mapping rules</h2>
        <Button
          disabled={!journey.canBuildCatalog.value}
          busy={pressed.busy("catalog-build", journey.busy.value)}
          onClick={() => void pressed.press("catalog-build", () => journey.buildCatalog())}
        >
          Build mapping catalog
        </Button>
        <Show when={review.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={review.notice}>{(message) => <Notice>{message}</Notice>}</Show>
        <Show when={review.opened}>
          <p class="text-sm text-muted">
            The first matching rule wins separately for folder, category, read and star state.
            “Preserve” claims that field; “No rule” lets a later rule decide. Historical Spam stays
            classified. Existing identical messages keep later edits.
          </p>
          <ul aria-label="Original selectors" class="divide-y divide-line border-y border-line">
            <For each={review.catalogPage} getKey={(record) => record.selectorSha256}>
              {(record) => (
                <li class="flex min-w-0 flex-col gap-2 py-3 text-sm">
                  <span class="break-all">{sourceMappingSelectorLabel(record)}</span>
                  <Button
                    variant="secondary"
                    disabled={journey.busy.value || !review.editable.value}
                    onClick={() => journey.select(record)}
                  >
                    Choose selector {record.ordinal + 1}
                  </Button>
                </li>
              )}
            </For>
          </ul>
          <div class="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              disabled={journey.busy.value}
              busy={pressed.busy("catalog-first", journey.busy.value)}
              onClick={() => void pressed.press("catalog-first", () => journey.catalog())}
            >
              First selectors
            </Button>
            <Button
              variant="secondary"
              disabled={journey.busy.value || !review.catalogCursor.value}
              busy={pressed.busy("catalog-next", journey.busy.value)}
              onClick={() =>
                void pressed.press("catalog-next", () =>
                  journey.catalog(review.catalogCursor.peek()),
                )
              }
            >
              Next selectors
            </Button>
          </div>
          <Show when={journey.selectedSelector}>
            {(record) => (
              <fieldset
                class="flex min-w-0 flex-col gap-3"
                disabled={journey.busy.value || !review.editable.value}
              >
                <legend class="break-all text-sm font-medium">
                  Rule for {sourceMappingSelectorLabel(record)}
                </legend>
                <div class="grid gap-3 sm:grid-cols-2">
                  <label class="flex flex-col gap-1 text-sm">
                    Original role
                    <select
                      class={field}
                      aria-label="Original role condition"
                      value={journey.originCondition.value}
                      onChange={(event) =>
                        (journey.originCondition.value = event.currentTarget
                          .value as typeof journey.originCondition.value)
                      }
                    >
                      <option value="">Any original role</option>
                      <option value="inbox">Inbox</option>
                      <option value="sent">Sent</option>
                      <option value="drafts">Drafts</option>
                    </select>
                  </label>
                  <label class="flex flex-col gap-1 text-sm">
                    Original folder
                    <select
                      class={field}
                      aria-label="Original folder condition"
                      value={journey.folderCondition.value}
                      onChange={(event) =>
                        (journey.folderCondition.value = event.currentTarget
                          .value as typeof journey.folderCondition.value)
                      }
                    >
                      <option value="">Any original folder</option>
                      {sourceFolderSchema.options.map((value) => (
                        <option key={value} value={value}>
                          {value === "archive" ? "archived at source" : value}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label class="flex flex-col gap-1 text-sm">
                    Folder action
                    <select
                      class={field}
                      aria-label="Folder action"
                      value={journey.folderAction.value}
                      onChange={(event) =>
                        (journey.folderAction.value = event.currentTarget
                          .value as typeof journey.folderAction.value)
                      }
                    >
                      <option value="">No rule for folder</option>
                      <option value="preserve">Preserve original folder</option>
                      <For each={journey.folderTargets}>
                        {(value) => <option value={value}>{value}</option>}
                      </For>
                    </select>
                  </label>
                  <label class="flex flex-col gap-1 text-sm">
                    Category action
                    <select
                      class={field}
                      aria-label="Category action"
                      value={journey.categoryAction.value}
                      onChange={(event) =>
                        (journey.categoryAction.value = event.currentTarget.value)
                      }
                    >
                      <option value="">No rule for category</option>
                      <option value="preserve">Preserve category</option>
                      <option value="clear">Clear category</option>
                      <For each={review.destinations} getKey={(category) => category.id}>
                        {(category) => <option value={`id:${category.id}`}>{category.name}</option>}
                      </For>
                    </select>
                  </label>
                  <label class="flex flex-col gap-1 text-sm">
                    Read action
                    <select
                      class={field}
                      aria-label="Read action"
                      value={journey.unreadAction.value}
                      onChange={(event) =>
                        (journey.unreadAction.value = event.currentTarget
                          .value as typeof journey.unreadAction.value)
                      }
                    >
                      <option value="">No rule for read state</option>
                      <option value="preserve">Preserve read state</option>
                      <option value="read">Mark read</option>
                      <option value="unread">Mark unread</option>
                    </select>
                  </label>
                  <label class="flex flex-col gap-1 text-sm">
                    Star action
                    <select
                      class={field}
                      aria-label="Star action"
                      value={journey.starredAction.value}
                      onChange={(event) =>
                        (journey.starredAction.value = event.currentTarget
                          .value as typeof journey.starredAction.value)
                      }
                    >
                      <option value="">No rule for star state</option>
                      <option value="preserve">Preserve star state</option>
                      <option value="starred">Star</option>
                      <option value="unstarred">Remove star</option>
                    </select>
                  </label>
                </div>
                <p class="text-sm text-muted">
                  Choose a specific original role and folder to see permitted folder destinations.
                  Categories must already exist in this workspace.
                </p>
                <div class="flex flex-wrap gap-2">
                  <Button
                    variant="ghost"
                    disabled={journey.busy.value}
                    busy={pressed.busy("categories-first", journey.busy.value)}
                    onClick={() =>
                      void pressed.press("categories-first", () => journey.categories())
                    }
                  >
                    First categories
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={journey.busy.value || !review.destinationCursor.value}
                    busy={pressed.busy("categories-next", journey.busy.value)}
                    onClick={() =>
                      void pressed.press("categories-next", () =>
                        journey.categories(review.destinationCursor.peek()),
                      )
                    }
                  >
                    Next categories
                  </Button>
                  <Button
                    disabled={journey.busy.value}
                    busy={pressed.busy("add-rule", journey.busy.value)}
                    onClick={() => void pressed.press("add-rule", () => journey.addRule())}
                  >
                    Add rule
                  </Button>
                </div>
              </fieldset>
            )}
          </Show>
          <p class="text-sm">
            {review.ruleCount} ordered rules ·{" "}
            {review.dirty.value ? "Unsaved changes" : "Saved choices"}
          </p>
          <ol aria-label="Ordered mapping rules" class="divide-y divide-line border-y border-line">
            <For
              each={journey.ruleRows}
              getKey={(row) => `${row.rule.ordinal}:${JSON.stringify(row.rule)}`}
            >
              {({ rule, label }) => (
                <li class="flex min-w-0 flex-col gap-2 py-3 text-sm">
                  <strong>Rule {rule.ordinal + 1}</strong>
                  <p class="break-all">
                    {label} · {rule.when.originFolder ?? "Any role"} /{" "}
                    {rule.when.folder ?? "Any folder"}
                  </p>
                  <p class="break-all">{sourceMappingRuleActions(rule)}</p>
                  <div class="flex flex-wrap gap-2">
                    <Button
                      variant="ghost"
                      disabled={journey.busy.value || !review.editable.value || rule.ordinal === 0}
                      busy={pressed.busy(`earlier:${rule.ordinal}`, journey.busy.value)}
                      onClick={() =>
                        void pressed.press(`earlier:${rule.ordinal}`, () =>
                          journey.moveRule(rule.ordinal, rule.ordinal - 1),
                        )
                      }
                    >
                      Earlier rule {rule.ordinal + 1}
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={
                        journey.busy.value ||
                        !review.editable.value ||
                        rule.ordinal + 1 >= review.ruleCount.value
                      }
                      busy={pressed.busy(`later:${rule.ordinal}`, journey.busy.value)}
                      onClick={() =>
                        void pressed.press(`later:${rule.ordinal}`, () =>
                          journey.moveRule(rule.ordinal, rule.ordinal + 1),
                        )
                      }
                    >
                      Later rule {rule.ordinal + 1}
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={journey.busy.value || !review.editable.value}
                      busy={pressed.busy(`remove:${rule.ordinal}`, journey.busy.value)}
                      onClick={() =>
                        void pressed.press(`remove:${rule.ordinal}`, () =>
                          journey.removeRule(rule.ordinal),
                        )
                      }
                    >
                      Remove rule {rule.ordinal + 1}
                    </Button>
                  </div>
                </li>
              )}
            </For>
          </ol>
          <div class="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              disabled={journey.busy.value || review.rulesOffset.value === 0}
              busy={pressed.busy("rules-previous", journey.busy.value)}
              onClick={() =>
                void pressed.press("rules-previous", () =>
                  journey.rulePage(Math.max(0, review.rulesOffset.peek() - 20)),
                )
              }
            >
              Previous rules
            </Button>
            <Button
              variant="ghost"
              disabled={
                journey.busy.value || review.rulesOffset.value + 20 >= review.ruleCount.value
              }
              busy={pressed.busy("rules-next", journey.busy.value)}
              onClick={() =>
                void pressed.press("rules-next", () =>
                  journey.rulePage(review.rulesOffset.peek() + 20),
                )
              }
            >
              Next rules
            </Button>
            <Button
              disabled={journey.busy.value || !review.canSave.value}
              busy={pressed.busy("save", journey.busy.value)}
              onClick={() => void pressed.press("save", () => journey.save())}
            >
              Save choices
            </Button>
          </div>
          <Show when={review.pending}>
            <div class="flex flex-col gap-2">
              <p role="status" class="text-sm">
                We couldn't confirm the last save. Recover it before editing.
              </p>
              <div class="flex flex-wrap gap-2">
                <Button
                  disabled={journey.busy.value}
                  busy={pressed.busy("recover", journey.busy.value)}
                  onClick={() => void pressed.press("recover", () => journey.recoverPending())}
                >
                  Recover saved choices
                </Button>
                <Button
                  disabled={journey.busy.value || !review.canRetryPending.value}
                  busy={pressed.busy("retry", journey.busy.value)}
                  onClick={() => void pressed.press("retry", () => journey.retryPending())}
                >
                  Retry same save
                </Button>
                <Button
                  disabled={journey.busy.value || !review.pendingComplete.value}
                  busy={pressed.busy("finalize", journey.busy.value)}
                  onClick={() => void pressed.press("finalize", () => journey.finalizePending())}
                >
                  Finalize saved choices
                </Button>
                <Button
                  variant="danger"
                  disabled={journey.busy.value || review.pendingComplete.value}
                  busy={pressed.busy("discard", journey.busy.value)}
                  onClick={() =>
                    void pressed.press("discard", () => journey.discardUnconfirmedSave())
                  }
                >
                  Discard unconfirmed save
                </Button>
              </div>
            </div>
          </Show>
          <Check
            label="I reviewed these saved choices for private declaration retention."
            approve={() => review.approve()}
            checked={review.approved}
            disabled={
              journey.busy.value ||
              !review.editable.value ||
              review.dirty.value ||
              !review.saved.value
            }
          />
          <div class="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={
                journey.busy.value ||
                review.dirty.value ||
                !!review.pending.value ||
                !review.saved.value
              }
              busy={pressed.busy("read-retention", journey.busy.value)}
              onClick={() => void pressed.press("read-retention", () => journey.inspectRetention())}
            >
              Read retained choices
            </Button>
            <Button
              disabled={journey.busy.value || !review.canRetain.value}
              busy={pressed.busy("retain", journey.busy.value)}
              onClick={() => void pressed.press("retain", () => journey.retain())}
            >
              Retain choices
            </Button>
            <Button
              variant="secondary"
              disabled={journey.busy.value || !review.canVerify.value}
              busy={pressed.busy("read-verification", journey.busy.value)}
              onClick={() =>
                void pressed.press("read-verification", () => journey.inspectVerification())
              }
            >
              Read verification
            </Button>
            <Button
              disabled={journey.busy.value || !review.canVerify.value}
              busy={pressed.busy("verify", journey.busy.value)}
              onClick={() => void pressed.press("verify", () => journey.verify())}
            >
              Verify mapping
            </Button>
          </div>
          <Show when={review.verification}>
            {(value) => (
              <p role="status" class="text-sm">
                Mapping {value.state} · {value.phase} · revision {value.revision}. Verification
                creates no mail; import approval is separate.
              </p>
            )}
          </Show>
        </Show>
      </section>
    </Card>
  );
}
function PublicationReview({
  journey,
  source,
  pressed,
}: {
  journey: SourceMappingJourneyModel;
  source: SourceTransferModel;
  pressed: Pressed;
}) {
  const publication = journey.publication;
  const summary = useComputed(() => {
    const durable = publication.durable.value,
      job = source.job.value,
      mailboxes = source.mailboxes.value,
      saved = journey.review.saved.value,
      historical = journey.frozenReview.value,
      dirty = journey.review.dirty.value,
      pending = journey.review.pending.value,
      rows = journey.ruleRows.value,
      offset = journey.review.rulesOffset.value;
    if (!durable) return null;
    const binding = durable.binding,
      mailbox = mailboxes.find((item) => item.id === binding.mailboxId),
      matchingSource =
        job &&
        job.id === binding.sourceJournalId &&
        bindImportMappingSourceRoot("source-v2", encodeArchiveMetadata(job.root, 16384))
          .rootSha256 === binding.sourceRootSha256
          ? job
          : null,
      matchingChoices =
        saved &&
        saved.draftId === binding.mappingReviewId &&
        hashImportMappingRoot(saved.root) === binding.mappingRootSha256
          ? saved
          : null;
    return {
      mailbox,
      source: matchingSource,
      ruleCount:
        historical?.publicationReference === durable.reference
          ? historical.root.rules.records
          : (matchingChoices?.root.rules.records ?? null),
      rows:
        historical?.publicationReference === durable.reference
          ? historical.rows
          : matchingChoices && !dirty && !pending
            ? rows
            : [],
      offset: historical?.publicationReference === durable.reference ? historical.offset : offset,
      historical: historical?.publicationReference === durable.reference,
      nextOffset:
        historical?.publicationReference === durable.reference ? historical.nextOffset : null,
    };
  });
  return (
    <Card>
      <section aria-label="Mapped publication review" class="flex flex-col gap-4">
        <h2 class="font-semibold">3. Review the import request</h2>
        <Show when={publication.error}>{(message) => <Alert>{message}</Alert>}</Show>
        <Show when={publication.notice}>{(message) => <Notice>{message}</Notice>}</Show>
        <Show when={publication.progress}>
          {(message) => (
            <p role="status" class="text-sm">
              {message}
            </p>
          )}
        </Show>
        <p class="text-sm text-muted">
          Restore and inspect saved requests without original files. Missing admission stays
          pending. Abandoning requires a permanent server fence; an admitted request remains in
          history.
        </p>
        <div class="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={journey.busy.value || !journey.hasSource.value}
            busy={pressed.busy("restore", journey.busy.value)}
            onClick={() => void pressed.press("restore", () => journey.restore())}
          >
            Restore saved request
          </Button>
          <Button
            variant="secondary"
            disabled={journey.busy.value || !journey.hasSource.value}
            busy={pressed.busy("inspect", journey.busy.value)}
            onClick={() => void pressed.press("inspect", () => journey.inspect())}
          >
            Inspect same request
          </Button>
          <Button
            variant="secondary"
            disabled={journey.busy.value || !publication.durable.value}
            busy={pressed.busy("receipt", journey.busy.value)}
            onClick={() => void pressed.press("receipt", () => journey.confirmReceipt())}
          >
            Confirm admission receipt
          </Button>
          <Button
            disabled={
              journey.busy.value ||
              journey.review.verification.value?.state !== "verified" ||
              journey.review.dirty.value ||
              !!journey.review.pending.value
            }
            busy={pressed.busy("prepare", journey.busy.value)}
            onClick={() => void pressed.press("prepare", () => journey.prepare())}
          >
            Prepare import request
          </Button>
          <Button
            variant="secondary"
            disabled={journey.busy.value || !publication.canPrepareSuccessor.value}
            busy={pressed.busy("successor", journey.busy.value)}
            onClick={() => void pressed.press("successor", () => journey.prepareSuccessor())}
          >
            Prepare successor request
          </Button>
        </div>
        <Show when={publication.durable}>
          {(value) => (
            <>
              <Button
                variant="secondary"
                disabled={journey.busy.value}
                busy={pressed.busy("saved-choices", journey.busy.value)}
                onClick={() =>
                  void pressed.press("saved-choices", () => journey.reviewSavedChoices())
                }
              >
                Review saved choices for this request
              </Button>
              <Show when={journey.frozenReview}>
                <p class="text-sm text-muted">
                  Read-only saved choices for this exact request are selected. Your current mapping
                  edits and pending saves are kept separately.
                </p>
                <Button
                  variant="ghost"
                  disabled={journey.busy.value}
                  onClick={() => journey.useCurrentChoices()}
                >
                  Return to current mapping choices
                </Button>
              </Show>
              <Show when={summary}>
                {(reviewed) => (
                  <div
                    role="group"
                    aria-label="Prepared import summary"
                    class="flex min-w-0 flex-col gap-3"
                  >
                    <h3 class="break-words font-medium">
                      {reviewed.source?.name ?? "Saved import request"}
                    </h3>
                    <p class="break-words text-sm">
                      Destination:{" "}
                      {reviewed.mailbox
                        ? `${reviewed.mailbox.name} · ${reviewed.mailbox.address}`
                        : "Saved inbox unavailable. Refresh this workspace before continuing."}
                    </p>
                    <Show when={() => reviewed.source}>
                      {() => (
                        <p class="text-sm">
                          {reviewed.source?.root.totalCount} source items ·{" "}
                          {reviewed.source?.root.readyCount} ready ·{" "}
                          {reviewed.source?.root.rejectedCount} rejected.
                        </p>
                      )}
                    </Show>
                    <p class="text-sm">
                      {reviewed.ruleCount === null
                        ? "Restore the matching saved choices to review this request's mappings."
                        : reviewed.ruleCount === 0
                          ? "No mapping rules. Original folders, read and star state are preserved."
                          : `${reviewed.ruleCount} ordered rules. The first matching rule wins separately for each field.`}
                    </p>
                    <Show when={() => reviewed.rows.length > 0}>
                      <ul aria-label="Prepared mapping choices" class="flex flex-col gap-1 text-sm">
                        <For each={() => reviewed.rows} getKey={(row) => row.rule.ordinal}>
                          {({ rule, label }) => (
                            <li class="break-all">
                              Rule {rule.ordinal + 1}: {label}. Original role:{" "}
                              {rule.when.originFolder ?? "any"}; original folder:{" "}
                              {rule.when.folder ?? "any"}. {sourceMappingRuleActions(rule)}
                            </li>
                          )}
                        </For>
                      </ul>
                      <p class="text-sm text-muted">
                        Showing saved rules {reviewed.offset + 1}–
                        {reviewed.offset + reviewed.rows.length}.{" "}
                        {reviewed.historical
                          ? "Use the saved request rule pages below to review this exact order; the editor above may contain different choices."
                          : "Review their original selectors and full order above."}
                      </p>
                    </Show>
                    <Show when={() => reviewed.historical}>
                      <div class="flex flex-wrap gap-2">
                        <Button
                          variant="ghost"
                          disabled={journey.busy.value}
                          busy={pressed.busy("frozen-first", journey.busy.value)}
                          onClick={() =>
                            void pressed.press("frozen-first", () => journey.frozenRulePage())
                          }
                        >
                          First saved request rules
                        </Button>
                        <Button
                          variant="ghost"
                          disabled={journey.busy.value || reviewed.nextOffset === null}
                          busy={pressed.busy("frozen-next", journey.busy.value)}
                          onClick={() => {
                            const next = reviewed.nextOffset;
                            if (next !== null)
                              void pressed.press("frozen-next", () => journey.frozenRulePage(next));
                          }}
                        >
                          Next saved request rules
                        </Button>
                      </div>
                    </Show>
                    <p class="text-sm text-muted">
                      Ready messages become mail in this inbox. Rejected items remain as evidence.
                      Original MIME, labels and metadata stay preserved.
                    </p>
                  </div>
                )}
              </Show>
              <details
                aria-label="Request details"
                class="min-w-0 border-t border-line pt-3 text-sm"
              >
                <summary class="cursor-pointer font-medium">Request details</summary>
                <dl class="mt-3 grid min-w-0 gap-2">
                  <dt class="font-medium">Source ID</dt>
                  <dd class="break-all">{value.binding.sourceJournalId}</dd>
                  <dt class="font-medium">Import request</dt>
                  <dd class="break-all">{value.binding.publicationId}</dd>
                  <dt class="font-medium">Destination inbox ID</dt>
                  <dd class="break-all">{value.binding.mailboxId}</dd>
                  <dt class="font-medium">Original source root</dt>
                  <dd class="break-all">{value.binding.sourceRootSha256}</dd>
                  <dt class="font-medium">Saved mapping</dt>
                  <dd class="break-all">{value.binding.mappingReviewId}</dd>
                  <dt class="font-medium">Mapping root</dt>
                  <dd class="break-all">{value.binding.mappingRootSha256}</dd>
                  <dt class="font-medium">Verified revision</dt>
                  <dd>{value.binding.verifiedIndexRevision}</dd>
                  <dt class="font-medium">Predecessor</dt>
                  <dd class="break-all">{value.binding.predecessorPublicationId ?? "None"}</dd>
                </dl>
              </details>
              <Show when={publication.receipt}>
                {(receipt) => (
                  <p role="status" class="text-sm">
                    {receipt.current ? "Current admission" : "Historical admission"} ·{" "}
                    {receipt.state}. A receipt does not automatically resume work.
                  </p>
                )}
              </Show>
              <div class="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  disabled={journey.busy.value || !publication.canApprove.value}
                  onClick={() => publication.approve()}
                >
                  Approve this import request
                </Button>
                <Button
                  disabled={journey.busy.value || !publication.canPublish.value}
                  busy={pressed.busy("publish", journey.busy.value)}
                  onClick={() => void pressed.press("publish", () => journey.publish())}
                >
                  Import reviewed mail
                </Button>
                <Button
                  variant="danger"
                  disabled={journey.busy.value || !publication.loaded.value}
                  busy={pressed.busy("abandon", journey.busy.value)}
                  onClick={() => void pressed.press("abandon", () => journey.abandon())}
                >
                  Abandon this request
                </Button>
                <Button
                  variant="secondary"
                  disabled={journey.busy.value}
                  busy={pressed.busy("report-read", journey.busy.value)}
                  onClick={() => void pressed.press("report-read", () => journey.reportPage())}
                >
                  Read import report
                </Button>
              </div>
              <Show when={publication.approved}>
                <p role="status" class="text-sm">
                  This exact request is approved for the current selected archive. Approval is
                  consumed by importing and clears on changes.
                </p>
              </Show>
            </>
          )}
        </Show>
        <Show when={publication.publication}>
          {(value) => (
            <p role="status">
              Mapped import complete: {value.importedCount} imported · {value.duplicateCount}{" "}
              duplicate · {value.rejectedCount} source rejections.
            </p>
          )}
        </Show>
        <Show when={journey.report}>
          {(value) => (
            <>
              <p role="status">
                {value.publication.importedCount} imported · {value.publication.duplicateCount}{" "}
                duplicate · {value.publication.rejectedCount} source rejections ·{" "}
                {value.publication.pendingCount} pending · {value.publication.unavailableCount}{" "}
                unavailable.{" "}
                {value.publication.reconciled
                  ? "Source accounting complete."
                  : "Not every item is accounted for yet."}
              </p>
              <ol
                aria-label="Mapped import report"
                class="divide-y divide-line border-y border-line"
              >
                <For each={() => value.items} getKey={(item) => item.sourceItemId}>
                  {(item) => (
                    <li class="break-all py-3 text-sm">
                      {item.ordinal + 1}. {item.preview.filename} ·{" "}
                      {item.issue ?? item.entry?.state ?? "Not yet registered"}
                    </li>
                  )}
                </For>
              </ol>
              <div class="flex flex-wrap gap-2">
                <Button
                  variant="ghost"
                  disabled={journey.busy.value}
                  busy={pressed.busy("report-first", journey.busy.value)}
                  onClick={() => void pressed.press("report-first", () => journey.reportPage())}
                >
                  First import report items
                </Button>
                <Button
                  variant="secondary"
                  disabled={journey.busy.value || value.nextOrdinal === null}
                  busy={pressed.busy("report-next", journey.busy.value)}
                  onClick={() => void pressed.press("report-next", () => journey.reportPage(true))}
                >
                  Next import report items
                </Button>
              </div>
            </>
          )}
        </Show>
        <p class="text-sm text-muted">
          Imports never send mail or trigger forwarding, classification or Notion actions. Review
          source rejections even after accounting completes.
        </p>
      </section>
    </Card>
  );
}
