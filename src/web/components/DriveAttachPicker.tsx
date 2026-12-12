import { useModel, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { File, Folder, Search, X } from "lucide-preact";
import { MAX_ATTACHMENT_BYTES } from "../../core/contracts/attachments.ts";
import type { DriveItem } from "../../core/contracts/drive.ts";
import { formatStorageBytes } from "../../core/contracts/service-policy.ts";
import { DriveModel } from "../../core/models/drive.ts";
import { useServices } from "../services.ts";
import { usePressed } from "../lib/pressed.ts";
import { Alert } from "./Alert.tsx";

/** Browses or searches Drive to pick one file for the open draft. Files over
 * the draft limit are listed but cannot be picked. */
export function DriveAttachPicker({
  disabled,
  onPick,
  onClose,
}: {
  disabled: boolean;
  /** Return the attach promise so that file's Attach button spins until it settles. */
  onPick: (item: DriveItem) => unknown;
  onClose: () => void;
}) {
  const { api } = useServices();
  const drive = useModel(() => new DriveModel(api, () => crypto.randomUUID()));
  const text = useSignal("");
  const pressed = usePressed();
  useSignalEffect(() => {
    void drive.open({ space: "personal", folderId: null });
  });
  const parentName = () => {
    const crumbs = drive.path.value;
    if (crumbs.length > 1) return crumbs[crumbs.length - 2]!.name;
    return drive.space.value === "personal" ? "My files" : "Shared";
  };
  const place = (next: Parameters<typeof drive.open>[0]) => {
    text.value = "";
    void drive.open(next);
  };
  return (
    <section class="drive-picker" aria-label="Attach from Drive">
      <div class="drive-picker-head">
        <span>
          {(["personal", "shared"] as const).map((space) => (
            <button
              key={space}
              type="button"
              class="quiet-button"
              aria-pressed={drive.space.value === space}
              onClick={() => place({ space, folderId: null })}
            >
              {space === "personal" ? "My files" : "Shared"}
            </button>
          ))}
        </span>
        <button
          type="button"
          class="icon-button has-tip"
          aria-label="Close Drive"
          data-tip="Close"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
      {/* Not a form: the picker sits inside the draft's form. */}
      <div role="search" class="drive-picker-search">
        <label>
          <Search size={15} aria-hidden="true" />
          <span class="sr-only">Search Drive</span>
          <input
            type="search"
            placeholder="File or folder name"
            maxLength={100}
            value={text.value}
            onInput={(event) => (text.value = event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              void pressed.press("search", () => drive.search(text.peek()));
            }}
          />
        </label>
        <button
          class="quiet-button"
          type="button"
          aria-busy={pressed.busy("search", drive.status.value === "loading") || undefined}
          onClick={() => void pressed.press("search", () => drive.search(text.peek()))}
        >
          Search
        </button>
      </div>
      <Show when={() => drive.path.value.length > 0 && !drive.searching.value}>
        <button
          type="button"
          class="text-button self-start"
          onClick={() => {
            const crumbs = drive.path.peek();
            place({ folderId: crumbs.length > 1 ? crumbs[crumbs.length - 2]!.id : null });
          }}
        >
          Back to {parentName()}
        </button>
      </Show>
      <Show when={drive.error}>{(message) => <Alert>{message}</Alert>}</Show>
      <Show when={drive.isEmpty}>
        <p class="text-muted">{drive.searching.value ? "Nothing matches." : "No files here."}</p>
      </Show>
      <ul
        class="flex max-h-64 flex-col overflow-y-auto empty:hidden"
        aria-busy={drive.status.value === "loading"}
      >
        <For each={drive.items} getKey={(item) => item.id}>
          {(item) => {
            const tooLarge = (item.size ?? 0) > MAX_ATTACHMENT_BYTES;
            return (
              <li class="flex min-h-11 items-center justify-between gap-2">
                {item.kind === "folder" ? (
                  <button
                    type="button"
                    class="flex min-w-0 items-center gap-2 text-left underline-offset-2 hover:underline"
                    onClick={() => place({ folderId: item.id })}
                  >
                    <Folder size={16} aria-hidden="true" />
                    <span class="break-words">{item.name}</span>
                  </button>
                ) : (
                  <>
                    <span class="flex min-w-0 items-center gap-2">
                      <File size={16} aria-hidden="true" />
                      <span class="min-w-0">
                        <span class="block break-words">{item.name}</span>
                        <small class="text-muted">
                          {formatStorageBytes(item.size ?? 0)}
                          {tooLarge ? " · too large to email" : ""}
                        </small>
                      </span>
                    </span>
                    <button
                      type="button"
                      class="quiet-button"
                      aria-label={`Attach ${item.name}`}
                      disabled={disabled || tooLarge}
                      aria-busy={pressed.busy(item.id, disabled) || undefined}
                      onClick={() => void pressed.press(item.id, () => onPick(item))}
                    >
                      Attach
                    </button>
                  </>
                )}
              </li>
            );
          }}
        </For>
      </ul>
    </section>
  );
}
