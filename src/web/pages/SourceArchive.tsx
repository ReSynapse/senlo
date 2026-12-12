import { useComputed, useModel, useSignal, useSignalEffect } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { useRef } from "preact/hooks";
import { SourceArchiveModel } from "../../core/models/source-archive.ts";
import { SourceTransfer } from "./SourceTransfer.tsx";
import { browserArchiveReviewCleanup } from "../archive-review-storage.ts";
import { useServices } from "../services.ts";
import { Alert, Notice } from "../components/Alert.tsx";
import { Button } from "../components/Button.tsx";
import { Card } from "../components/Card.tsx";
import { PageHeader } from "../components/PageHeader.tsx";
import { usePressed } from "../lib/pressed.ts";

/** Development-only paired raw-source export and fresh source review. */
export function SourceArchive() {
  const { api, session, organizations } = useServices(),
    restoreBusy = useSignal(false);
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
      () =>
        new SourceArchiveModel(
          api,
          context,
          restoreBusy,
          () => crypto.randomUUID(),
          () => new Date().toISOString(),
        ),
    ),
    supported = browserArchiveReviewCleanup.supported(),
    downloadUrl = useRef<string | null>(null);
  const pressed = usePressed();
  const disabled = useComputed(
    () => !context.value || model.busy.value || restoreBusy.value || model.cleanupBlocked.value,
  );
  function revoke() {
    if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
    downloadUrl.current = null;
  }
  useSignalEffect(() => {
    void context.value;
    void model.mode.value;
    void model.volume.value;
    void model.complete.value;
    revoke();
    return revoke;
  });
  function save(file: { filename: string; bytes: Uint8Array } | null, type: string) {
    if (!file) return;
    revoke();
    const url = URL.createObjectURL(new Blob([new Uint8Array(file.bytes)], { type }));
    downloadUrl.current = url;
    const link = document.createElement("a");
    link.href = url;
    link.download = file.filename;
    link.click();
  }
  return (
    <div class="flex min-w-0 flex-col gap-6 [&_button]:min-h-11">
      <PageHeader
        title="Original source archives"
        description="Save retained Proton, EML or MBOX input files, verify the saved archive, then review a fresh import."
      />
      <p class="text-sm text-muted">
        Development preview. Keep original files until the saved archive and every import outcome
        have been reviewed.{" "}
        <a class="underline" href="/app/mail-transfer">
          Return to Import / export
        </a>
      </p>
      <p class="text-sm text-muted">
        Original source archives include rejected and unrecognized inputs. To save current mailbox
        messages and later edits, use{" "}
        <a class="underline" href="/app/mail-transfer/portable-preview">
          mailbox archives
        </a>
        .
      </p>
      <nav aria-label="Source archive operation" class="flex flex-wrap gap-2">
        <Button
          variant={model.mode.value === "export" ? "primary" : "secondary"}
          disabled={!model.canSwitch.value || !supported}
          onClick={() => model.switchMode("export")}
        >
          Export original sources
        </Button>
        <Button
          variant={model.mode.value === "restore" ? "primary" : "secondary"}
          disabled={!model.canSwitch.value || !supported}
          onClick={() => model.switchMode("restore")}
        >
          Review saved source archive
        </Button>
      </nav>
      <Show when={() => !context.value}>
        <Alert>Original source archives require an owner or admin in the current workspace.</Alert>
      </Show>
      <Show when={() => !supported}>
        <Alert>
          This browser needs IndexedDB and Web Locks to verify and review saved archives. Your saved
          source files stay on the server.
        </Alert>
      </Show>
      <Show when={model.error}>
        {(message) => (
          <Alert>
            {message}
            {model.started.value && !model.complete.value && !model.volume.value
              ? " Stop locally to start a fresh export."
              : ""}
          </Alert>
        )}
      </Show>
      <Show when={model.notice}>{(message) => <Notice>{message}</Notice>}</Show>
      <Show when={model.cleanupBlocked}>
        <Alert>
          Local export cleanup failed. Close this page before another source archive operation.
        </Alert>
      </Show>
      <Show when={model.progress}>
        {(message) => (
          <p role="status" class="text-sm text-muted">
            {message}
          </p>
        )}
      </Show>
      <Show when={() => model.mode.value === "export"}>
        <Card>
          <section aria-label="Original source export" class="flex min-w-0 flex-col gap-4">
            <h2 class="font-semibold">Choose a retained source import</h2>
            <p class="text-sm text-muted">
              Every original file must already be retained and verified. Message normalization or
              publication can remain incomplete. Export reads the saved originals and creates no
              mail or automations.
            </p>
            <ul class="flex flex-col gap-3">
              <For each={model.journals} getKey={(job) => job.id}>
                {(job) => (
                  <li class="flex min-w-0 flex-col gap-3 [&>button]:h-auto [&>button]:min-h-11 [&>button]:py-2 sm:flex-row sm:items-center sm:[&>button]:max-w-1/2">
                    <div class="min-w-0 flex-1 break-words text-sm">
                      <strong>{job.name}</strong>
                      <p class="text-muted">
                        {job.root.source} · {job.root.sourceFileCount} original files ·{" "}
                        {job.root.sourceBytes.toLocaleString()} bytes
                      </p>
                      <p class="text-muted">{job.createdAt}</p>
                      <Show when={() => job.state !== "source_verified"}>
                        <p>Finish retaining these files before exporting.</p>
                      </Show>
                    </div>
                    <Button
                      variant="secondary"
                      disabled={
                        disabled.value ||
                        !supported ||
                        model.started.value ||
                        job.state !== "source_verified"
                      }
                      busy={pressed.busy(`start:${job.id}`, model.busy.value)}
                      onClick={() =>
                        void pressed.press(`start:${job.id}`, () => model.start(job.id))
                      }
                    >
                      <span class="min-w-0 break-words">Export {job.name}</span>
                    </Button>
                  </li>
                )}
              </For>
            </ul>
            <Show
              when={() => !model.busy.value && !model.listed.value && !model.journals.value.length}
            >
              <p class="text-sm text-muted">Source imports are not loaded. Refresh to try again.</p>
            </Show>
            <Show
              when={() => !model.busy.value && model.listed.value && !model.journals.value.length}
            >
              <p class="text-sm text-muted">
                No source imports on this page.{" "}
                <a class="underline" href="/app/mail-transfer/preview">
                  Review an original Proton, EML or MBOX import
                </a>{" "}
                to retain its source files.
              </p>
            </Show>
            <div class="flex flex-wrap gap-2">
              <Button
                variant="ghost"
                disabled={disabled.value || model.started.value}
                busy={pressed.busy("refresh", model.busy.value)}
                onClick={() => void pressed.press("refresh", () => model.refresh())}
              >
                Refresh source imports
              </Button>
              <Button
                variant="secondary"
                disabled={disabled.value || model.started.value || !model.nextCursor.value}
                busy={pressed.busy("next", model.busy.value)}
                onClick={() => void pressed.press("next", () => model.refresh(true))}
              >
                Next source imports
              </Button>
            </div>
            <Show when={model.volume}>
              {(volume) => (
                <div class="flex min-w-0 flex-col gap-3 border-t border-line pt-4">
                  <h3 class="font-semibold">Save source volume {volume.index}</h3>
                  <p class="break-all text-sm">
                    {volume.filename} · {volume.size.toLocaleString()} bytes
                  </p>
                  <Button
                    disabled={disabled.value}
                    onClick={() => save(model.downloadVolume(), "application/zip")}
                  >
                    Download source volume {volume.index}
                  </Button>
                  <label class="flex min-h-11 items-start gap-2 py-1 text-sm">
                    <input
                      type="checkbox"
                      disabled={disabled.value || !model.offered.value}
                      checked={model.saved.value}
                      onChange={(event) => {
                        model.saved.value = event.currentTarget.checked;
                      }}
                    />
                    I saved this source volume and will keep it with source-evidence.json.
                  </label>
                  <Button
                    disabled={!model.canAdvance.value}
                    busy={pressed.busy("advance", model.busy.value)}
                    onClick={() => void pressed.press("advance", () => model.advance())}
                  >
                    {volume.finalVolume
                      ? "Verify final source inventory"
                      : "Prepare next source volume"}
                  </Button>
                </div>
              )}
            </Show>
            <Show when={model.complete}>
              {(root) => (
                <div class="flex min-w-0 flex-col gap-3 border-t border-line pt-4" role="status">
                  <h3 class="font-semibold">Original source archive complete</h3>
                  <p class="text-sm">
                    {root.source.root.sourceFileCount} original files ·{" "}
                    {root.source.root.sourceBytes.toLocaleString()} bytes · {root.volumeCount}{" "}
                    volumes verified.
                  </p>
                  <Button
                    disabled={disabled.value}
                    onClick={() => save(model.downloadManifest(), "application/json")}
                  >
                    Download source-evidence.json
                  </Button>
                  <p class="text-sm text-muted">
                    Keep source-evidence.json with every ZIP volume. Select that saved copy under
                    Review saved source archive to verify the actual files and inspect a fresh
                    import.
                  </p>
                </div>
              )}
            </Show>
            <p class="text-sm text-muted">
              A download offer and confirmation do not prove a durable saved copy. An interrupted
              export remains incomplete without source-evidence.json; keep the original source.
            </p>
            <Button
              variant="ghost"
              disabled={!context.value}
              onClick={() => {
                revoke();
                model.stop();
              }}
            >
              Stop locally / clear source export
            </Button>
          </section>
        </Card>
      </Show>
      <Show when={() => model.mode.value === "restore" && !!context.value && supported}>
        <SourceTransfer portable activity={restoreBusy} />
      </Show>
    </div>
  );
}
