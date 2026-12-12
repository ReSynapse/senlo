import { useModel, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import type { ReadonlySignal } from "@preact/signals-core";
import { useRef } from "preact/hooks";
import { MailExportModel } from "../../core/models/mail-export.ts";
import { useServices } from "../services.ts";
import { Alert } from "./Alert.tsx";
import { Button } from "./Button.tsx";
import { Card } from "./Card.tsx";
import { usePressed } from "../lib/pressed.ts";

async function digest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function MailExport({ workspace }: { workspace: ReadonlySignal<string | null> }) {
  const { api } = useServices();
  const model = useModel(
    () =>
      new MailExportModel(
        api,
        workspace,
        digest,
        () => crypto.randomUUID(),
        () => new Date().toISOString(),
      ),
  );
  const downloadUrl = useRef<string | null>(null);
  const pressed = usePressed();
  function clearDownload() {
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
    downloadUrl.current = null;
  }
  useSignalEffect(() => {
    void workspace.value;
    clearDownload();
    return clearDownload;
  });
  function save(bytes: Uint8Array, filename: string, type: string) {
    clearDownload();
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
    downloadUrl.current = url;
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
  }
  function saveVolume() {
    const file = model.downloadVolume();
    if (file) save(file.bytes, file.filename, "application/zip");
  }
  function saveManifest() {
    const manifest = model.complete.peek();
    if (manifest)
      save(
        new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
        "manifest.json",
        "application/json",
      );
  }
  function reset() {
    clearDownload();
    model.reset();
  }
  function next() {
    clearDownload();
    void pressed.press("next", () => model.next());
  }
  return (
    <Card>
      <section aria-label="Portable mailbox export" class="flex flex-col gap-4">
        <h2 class="font-semibold">Export a complete mailbox</h2>
        <fieldset class="flex flex-col gap-2" disabled={model.busy.value || model.started.value}>
          <legend class="sr-only">Export format</legend>
          <label class="flex items-start gap-3 text-sm">
            <input
              type="radio"
              name="export-format"
              class="mt-1 accent-accent"
              checked={model.format.value === "senlo"}
              onChange={() => (model.format.value = "senlo")}
            />
            <span>
              <strong class="font-medium">ReSynapse Mail backup</strong>
              <span class="block text-muted">
                Restores everything here: folders, state, originals and attachments.
              </span>
            </span>
          </label>
          <label class="flex items-start gap-3 text-sm">
            <input
              type="radio"
              name="export-format"
              class="mt-1 accent-accent"
              checked={model.format.value === "mbox"}
              onChange={() => (model.format.value = "mbox")}
            />
            <span>
              <strong class="font-medium">MBOX</strong>
              <span class="block text-muted">
                Opens in Apple Mail, Thunderbird and most mail apps. One file per folder.
              </span>
            </span>
          </label>
        </fieldset>
        <p class="text-sm text-muted">
          {model.format.value === "mbox"
            ? "Large mailboxes download in several ZIP files. Save each one, then unzip them and import every .mbox file."
            : "Large mailboxes download in several parts. Save every part, then the final manifest.json, in one folder."}
        </p>
        <Show when={model.error}>
          {(error) => (
            <Alert>
              {error}
              {model.started.value
                ? " Earlier volumes do not form a complete export. Start a fresh export after resolving the problem."
                : ""}
            </Alert>
          )}
        </Show>
        <Show when={model.progress}>
          {(progress) => (
            <p role="status" class="text-sm">
              {progress}
            </p>
          )}
        </Show>
        <label for="export-mailbox" class="text-sm font-medium">
          Mailbox to export
        </label>
        <select
          id="export-mailbox"
          value={model.mailboxId.value}
          disabled={model.busy.value || model.started.value}
          onChange={(event) => (model.mailboxId.value = event.currentTarget.value)}
          class="field-select w-full"
        >
          <option value="">Choose a mailbox</option>
          <For each={model.mailboxes} getKey={(box) => box.id}>
            {(box) => (
              <option value={box.id}>
                {box.name} · {box.address}
              </option>
            )}
          </For>
        </select>
        <div class="flex flex-wrap gap-2">
          <Button
            disabled={!model.canStart.value}
            busy={pressed.busy("start", model.busy.value)}
            onClick={() => void pressed.press("start", () => model.start())}
          >
            Prepare mailbox export
          </Button>
          <Button
            variant="ghost"
            disabled={model.busy.value || model.started.value}
            busy={pressed.busy("refresh", model.busy.value)}
            onClick={() => void pressed.press("refresh", () => model.loadMailboxes())}
          >
            Reload mailboxes
          </Button>
          <Show when={model.started}>
            <Button variant="ghost" onClick={reset}>
              Start a new export
            </Button>
          </Show>
        </div>
        <Show when={model.volume}>
          {(volume) => (
            <div class="flex flex-wrap gap-2">
              <Button
                disabled={model.busy.value || Boolean(model.error.value)}
                onClick={saveVolume}
              >
                {model.format.value === "mbox"
                  ? `Download file ${volume.index}`
                  : `Download volume ${volume.index}`}
              </Button>
              <Button
                variant="secondary"
                disabled={!model.downloaded.value || model.busy.value || Boolean(model.error.value)}
                busy={pressed.busy("next", model.busy.value)}
                onClick={next}
              >
                {model.format.value === "mbox"
                  ? volume.finalVolume
                    ? "Check the export"
                    : "I saved this file — prepare next"
                  : volume.finalVolume
                    ? "Verify complete export"
                    : "I saved this volume — prepare next"}
              </Button>
            </div>
          )}
        </Show>
        <Show when={model.complete}>
          {() => <Button onClick={saveManifest}>Download manifest.json</Button>}
        </Show>
        <Show when={model.mboxComplete}>
          {(done) => (
            <p role="status" class="text-sm font-medium">
              Done. {done.totalCount.toLocaleString()} messages are in your saved files.
            </p>
          )}
        </Show>
      </section>
    </Card>
  );
}
