import { useModel, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { File, Folder, FolderPlus, Search, Trash2, Upload } from "lucide-preact";
import type { TargetedEvent, TargetedSubmitEvent } from "preact";
import { formatStorageBytes } from "../../core/contracts/service-policy.ts";
import {
  DRIVE_KEPT_VERSIONS,
  type DriveItem,
  type DriveVersion,
} from "../../core/contracts/drive.ts";
import { mayPreview } from "../../core/drive-preview.ts";
import { DriveModel } from "../../core/models/drive.ts";
import { Alert } from "../components/Alert.tsx";
import { BUTTON_CLASSES, Button } from "../components/Button.tsx";
import { ConfirmationDialog } from "../components/ConfirmationDialog.tsx";
import { DrivePreview } from "../components/DrivePreview.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { TextField } from "../components/TextField.tsx";
import { useServices } from "../services.ts";
import { Loading } from "../components/Loading.tsx";
import { usePressed } from "../lib/pressed.ts";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

/** Saves exact bytes as an opaque download; Drive files never render inline. */
function save(name: string, bytes: Uint8Array) {
  const url = URL.createObjectURL(
    new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function Drive() {
  const { api, organizations } = useServices();
  const drive = useModel(() => new DriveModel(api, () => crypto.randomUUID()));
  // Preview bytes stay in component state, never in the shared model.
  const previewing = useSignal<{ item: DriveItem; bytes: Uint8Array } | null>(null);
  const folderName = useSignal(""),
    creating = useSignal(false),
    renaming = useSignal<DriveItem | null>(null),
    newName = useSignal(""),
    deleting = useSignal<DriveItem | null>(null),
    searchText = useSignal("");
  // Writes share one busy flag; only the button that started one shows the spinner.
  const pressed = usePressed(),
    running = (key: string) => pressed.busy(key, drive.busy.value);

  useSignalEffect(() => {
    if (organizations.activeId.value) void drive.open({ space: "personal", folderId: null });
  });
  // The server enforces this too: only owners and admins change shared items.
  const manages = (item: DriveItem) => item.space === "personal" || organizations.canManage.value;

  async function onUpload(event: TargetedEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    for (const file of Array.from(input.files ?? [])) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const sent = await pressed.press("upload", () =>
        drive.upload({ name: file.name, type: file.type, bytes }),
      );
      if (!sent) break;
    }
    input.value = "";
  }
  async function onCreateFolder(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = folderName.value.trim();
    if (name && (await pressed.press("folder", () => drive.createFolder(name)))) {
      folderName.value = "";
      creating.value = false;
    }
  }
  async function onRename(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const item = renaming.value,
      name = newName.value.trim();
    if (item && (await pressed.press("rename", () => drive.rename(item.id, name))))
      renaming.value = null;
  }
  async function onUploadVersion(event: TargetedEvent<HTMLInputElement>) {
    const input = event.currentTarget,
      file = input.files?.[0];
    if (file) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      await pressed.press("version", () =>
        drive.uploadVersion({ name: file.name, type: file.type, bytes }),
      );
    }
    input.value = "";
  }
  async function downloadVersion(version: DriveVersion) {
    const name = drive.versions.peek()?.item.name ?? "file";
    try {
      save(name, await drive.downloadVersion(version));
    } catch {
      drive.error.value = "This version could not be downloaded. Try again.";
    }
  }
  async function preview(item: DriveItem) {
    try {
      previewing.value = { item, bytes: await drive.download(item) };
    } catch {
      drive.error.value = "This file could not be previewed. Try again.";
    }
  }
  async function download(item: DriveItem) {
    try {
      save(item.name, await drive.download(item));
    } catch {
      drive.error.value = "This file could not be downloaded. Try again.";
    }
  }
  const spaceLabel = () => (drive.space.value === "personal" ? "My files" : "Shared");

  return (
    <div class="flex flex-col gap-6">
      <PageHeader
        title="Drive"
        description={
          <Show when={organizations.active}>
            {(org) =>
              drive.space.value === "personal" ? (
                <>Only you can see My files in {org.name}.</>
              ) : (
                <>Everyone in {org.name} can see Shared files.</>
              )
            }
          </Show>
        }
      />

      <nav class="flex flex-wrap gap-2" aria-label="Drive spaces">
        {(["personal", "shared"] as const).map((space) => (
          <Button
            key={space}
            variant={drive.space.value === space && !drive.trash.value ? "primary" : "secondary"}
            aria-pressed={drive.space.value === space && !drive.trash.value}
            onClick={() => {
              searchText.value = "";
              void drive.open({ space, folderId: null });
            }}
          >
            {space === "personal" ? "My files" : "Shared"}
          </Button>
        ))}
        <Button
          variant={drive.trash.value ? "primary" : "secondary"}
          aria-pressed={drive.trash.value}
          onClick={() => {
            searchText.value = "";
            void drive.open({ trash: true });
          }}
        >
          <Trash2 size={16} aria-hidden="true" /> Trash
        </Button>
      </nav>

      <Show when={() => !drive.trash.value}>
        <form
          role="search"
          class="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void drive.search(searchText.peek());
          }}
        >
          <label class="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-control border border-line bg-surface px-3 sm:max-w-sm">
            <Search size={16} aria-hidden="true" />
            <span class="sr-only">Search {spaceLabel()}</span>
            <input
              type="search"
              class="min-w-0 flex-1 bg-transparent text-sm text-ink placeholder:text-muted focus-visible:outline-none"
              placeholder="File or folder name"
              maxLength={100}
              value={searchText.value}
              onInput={(event) => (searchText.value = event.currentTarget.value)}
            />
          </label>
          <Button type="submit" variant="secondary">
            Search
          </Button>
        </form>
      </Show>

      <Show when={drive.searching}>
        <div class="flex flex-wrap items-center justify-between gap-3 text-sm">
          <p>
            Names in {spaceLabel()} containing <strong>{drive.query.value.trim()}</strong>
          </p>
          <Button
            variant="ghost"
            onClick={() => {
              searchText.value = "";
              void drive.search("");
            }}
          >
            Clear search
          </Button>
        </div>
      </Show>

      <Show when={() => !drive.trash.value && !drive.searching.value}>
        <div class="flex flex-wrap items-center justify-between gap-3">
          <nav aria-label="Folder path" class="flex flex-wrap items-center gap-1 text-sm">
            <Button variant="ghost" onClick={() => void drive.open({ folderId: null })}>
              {spaceLabel()}
            </Button>
            <For each={drive.path}>
              {(crumb) => (
                <>
                  <span aria-hidden="true">/</span>
                  <Button variant="ghost" onClick={() => void drive.open({ folderId: crumb.id })}>
                    {crumb.name}
                  </Button>
                </>
              )}
            </For>
          </nav>
          <div class="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={() => (creating.value = !creating.value)}>
              <FolderPlus size={16} aria-hidden="true" /> New folder
            </Button>
            <label
              class={`${BUTTON_CLASSES.primary} cursor-pointer`}
              aria-busy={running("upload") || undefined}
            >
              <Upload size={16} aria-hidden="true" /> Upload files
              <input
                type="file"
                multiple
                class="sr-only"
                aria-label="Upload files"
                disabled={drive.busy.value}
                onChange={(event) => void onUpload(event)}
              />
            </label>
          </div>
        </div>
        <Show when={creating}>
          <form class="flex flex-wrap items-end gap-3" onSubmit={onCreateFolder} noValidate>
            <TextField label="Folder name" value={folderName} />
            <Button type="submit" busy={running("folder")} disabled={drive.busy.value}>
              Create folder
            </Button>
          </form>
        </Show>
      </Show>

      <Show when={drive.moving}>
        {(item) => (
          <div
            class="flex flex-wrap items-center justify-between gap-3 rounded-card border border-line bg-surface p-3 text-sm"
            role="region"
            aria-label="Move"
          >
            <span>
              Moving <strong>{item.name}</strong>. Open the folder it should go to.
            </span>
            <span class="flex gap-2">
              <Button
                disabled={!drive.canMoveHere.value || drive.busy.value}
                busy={running("move")}
                onClick={() => void pressed.press("move", () => drive.moveHere())}
              >
                Move here
              </Button>
              <Button variant="ghost" onClick={() => (drive.moving.value = null)}>
                Cancel
              </Button>
            </span>
          </div>
        )}
      </Show>

      <Show when={drive.error}>
        {(message) => (
          <Alert>
            {message}
            <Show when={drive.retryable}>
              {(name) => (
                <>
                  {" "}
                  <Button
                    variant="secondary"
                    busy={running("upload")}
                    onClick={() => void pressed.press("upload", () => drive.retryUpload())}
                  >
                    Retry {name}
                  </Button>
                </>
              )}
            </Show>
          </Alert>
        )}
      </Show>
      <p class="text-sm text-muted empty:hidden" role="status">
        {drive.notice.value}
      </p>

      <section
        aria-label={
          drive.trash.value
            ? "Trash"
            : drive.searching.value
              ? "Search results"
              : `${spaceLabel()} items`
        }
        aria-busy={drive.status.value === "loading"}
      >
        <Show when={() => drive.status.value === "loading" && drive.items.value.length === 0}>
          <Loading label="Loading files…" />
        </Show>
        <Show when={drive.isEmpty}>
          <p class="text-sm text-muted">
            {drive.trash.value
              ? "Trash is empty. Items stay here for 30 days."
              : drive.searching.value
                ? "Nothing matches. Items in Trash are not searched."
                : "No files here yet. Upload files or create a folder."}
          </p>
        </Show>
        <ul class="flex flex-col divide-y divide-line rounded-card border border-line bg-surface empty:hidden">
          <For each={drive.items} getKey={(item) => item.id}>
            {(item) => (
              <li class="flex flex-wrap items-center justify-between gap-3 p-3">
                <div class="flex min-w-0 items-center gap-3">
                  {item.kind === "folder" ? (
                    <Folder size={18} aria-hidden="true" />
                  ) : (
                    <File size={18} aria-hidden="true" />
                  )}
                  <div class="min-w-0">
                    {item.kind === "folder" && !drive.trash.value ? (
                      <button
                        type="button"
                        class="break-words text-left font-medium underline-offset-2 hover:underline"
                        onClick={() => {
                          searchText.value = "";
                          void drive.open({ folderId: item.id });
                        }}
                      >
                        {item.name}
                      </button>
                    ) : (
                      <p class="break-words font-medium">{item.name}</p>
                    )}
                    <p class="text-xs text-muted">
                      {item.size === null ? "Folder" : formatStorageBytes(item.size)} ·{" "}
                      {drive.trash.value && item.trashedAt
                        ? `Trashed ${dateFormat.format(new Date(item.trashedAt))}`
                        : dateFormat.format(new Date(item.updatedAt))}
                    </p>
                  </div>
                </div>
                <div class="flex flex-wrap gap-1">
                  {drive.trash.value ? (
                    manages(item) && (
                      <>
                        <Button
                          variant="secondary"
                          aria-label={`Restore ${item.name}`}
                          busy={running(`restore:${item.id}`)}
                          disabled={drive.busy.value}
                          onClick={() =>
                            void pressed.press(`restore:${item.id}`, () => drive.restore(item))
                          }
                        >
                          Restore
                        </Button>
                        <Button
                          variant="danger"
                          aria-label={`Delete ${item.name} forever`}
                          disabled={drive.busy.value}
                          onClick={() => (deleting.value = item)}
                        >
                          Delete forever
                        </Button>
                      </>
                    )
                  ) : (
                    <>
                      {drive.searching.value && item.kind === "file" && (
                        <Button
                          variant="ghost"
                          aria-label={`Show ${item.name} in its folder`}
                          onClick={() => {
                            searchText.value = "";
                            void drive.open({ folderId: item.parentId });
                          }}
                        >
                          Show in folder
                        </Button>
                      )}
                      {item.kind === "file" && (
                        <Button
                          variant="ghost"
                          aria-label={`Download ${item.name}`}
                          onClick={() => void download(item)}
                        >
                          Download
                        </Button>
                      )}
                      {item.kind === "file" && mayPreview(item.type) && (
                        <Button
                          variant="ghost"
                          aria-label={`Preview ${item.name}`}
                          onClick={() => void preview(item)}
                        >
                          Preview
                        </Button>
                      )}
                      {item.kind === "file" && (
                        <Button
                          variant="ghost"
                          aria-label={`Versions of ${item.name}`}
                          onClick={() => void drive.openVersions(item)}
                        >
                          Versions
                        </Button>
                      )}
                      {manages(item) && (
                        <>
                          <Button
                            variant="ghost"
                            aria-label={`Rename ${item.name}`}
                            disabled={drive.busy.value}
                            onClick={() => {
                              newName.value = item.name;
                              renaming.value = item;
                            }}
                          >
                            Rename
                          </Button>
                          <Button
                            variant="ghost"
                            aria-label={`Move ${item.name}`}
                            disabled={drive.busy.value}
                            onClick={() => (drive.moving.value = item)}
                          >
                            Move
                          </Button>
                          <Button
                            variant="danger"
                            aria-label={`Move ${item.name} to Trash`}
                            busy={running(`trash:${item.id}`)}
                            disabled={drive.busy.value}
                            onClick={() =>
                              void pressed.press(`trash:${item.id}`, () => drive.moveToTrash(item))
                            }
                          >
                            Trash
                          </Button>
                        </>
                      )}
                    </>
                  )}
                </div>
                {previewing.value?.item.id === item.id && (
                  <section
                    class="flex w-full flex-col gap-2 rounded-card bg-canvas p-3"
                    aria-label={`Preview of ${item.name}`}
                  >
                    <DrivePreview name={item.name} bytes={previewing.value.bytes} />
                    <div>
                      <Button variant="ghost" onClick={() => (previewing.value = null)}>
                        Close preview
                      </Button>
                    </div>
                  </section>
                )}
                <Show when={() => drive.versions.value?.item.id === item.id}>
                  <section
                    class="flex w-full flex-col gap-2 rounded-card bg-canvas p-3"
                    aria-label={`Versions of ${item.name}`}
                  >
                    <div class="flex flex-wrap items-center justify-between gap-2">
                      <p class="text-sm font-medium">
                        Versions · the newest {DRIVE_KEPT_VERSIONS} are kept
                      </p>
                      <span class="flex flex-wrap gap-2">
                        <label
                          class={`${BUTTON_CLASSES.secondary} cursor-pointer`}
                          aria-busy={running("version") || undefined}
                        >
                          <Upload size={16} aria-hidden="true" /> Upload new version
                          <input
                            type="file"
                            class="sr-only"
                            aria-label={`Upload a new version of ${item.name}`}
                            disabled={drive.busy.value}
                            onChange={(event) => void onUploadVersion(event)}
                          />
                        </label>
                        <Button variant="ghost" onClick={() => drive.closeVersions()}>
                          Close
                        </Button>
                      </span>
                    </div>
                    <ul class="flex flex-col gap-1">
                      {(drive.versions.value?.versions ?? []).map((version) => {
                        const when = timeFormat.format(new Date(version.createdAt));
                        return (
                          <li
                            key={version.id}
                            class="flex flex-wrap items-center justify-between gap-2 text-sm"
                          >
                            <span>
                              {when} · {formatStorageBytes(version.size)}
                              {version.current && <strong> · Current</strong>}
                            </span>
                            <span class="flex gap-1">
                              <Button
                                variant="ghost"
                                aria-label={`Download version from ${when}`}
                                onClick={() => void downloadVersion(version)}
                              >
                                Download
                              </Button>
                              {!version.current && (
                                <Button
                                  variant="secondary"
                                  aria-label={`Restore version from ${when}`}
                                  busy={running(`version:${version.id}`)}
                                  disabled={drive.busy.value}
                                  onClick={() =>
                                    void pressed.press(`version:${version.id}`, () =>
                                      drive.restoreVersion(version),
                                    )
                                  }
                                >
                                  Restore
                                </Button>
                              )}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                </Show>
                <Show when={() => renaming.value?.id === item.id}>
                  <form
                    class="flex w-full flex-wrap items-end gap-3"
                    onSubmit={onRename}
                    noValidate
                  >
                    <TextField label="New name" value={newName} />
                    <Button type="submit" busy={running("rename")} disabled={drive.busy.value}>
                      Save name
                    </Button>
                    <Button variant="ghost" onClick={() => (renaming.value = null)}>
                      Cancel
                    </Button>
                  </form>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </section>

      <Show when={deleting}>
        {(item) => (
          <ConfirmationDialog
            title={`Delete ${item.name} forever?`}
            confirmLabel="Delete forever"
            busy={running("delete")}
            disabled={drive.busy.value}
            error={drive.error.value}
            cancel={() => (deleting.value = null)}
            confirm={() =>
              void pressed
                .press("delete", () => drive.deleteForever(item))
                .then((done) => {
                  if (done) deleting.value = null;
                })
            }
          >
            {item.kind === "folder"
              ? "The folder and everything in it are removed. This cannot be undone."
              : "The file is removed. This cannot be undone."}
          </ConfirmationDialog>
        )}
      </Show>
    </div>
  );
}
