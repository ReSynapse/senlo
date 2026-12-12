import { useSignal } from "@preact/signals";
import { For, Show } from "@preact/signals/utils";
import { ApiError } from "../../core/api/client.ts";
import { ChevronDown, Download, HardDrive, Paperclip, X } from "lucide-preact";
import type { AttachmentsModel } from "../../core/models/attachments.ts";
import { EMAIL_ATTACHMENT_LIMIT, MAX_ATTACHMENT_BYTES } from "../../core/contracts/attachments.ts";
import { displayFileName } from "../../core/mail-file-metadata.ts";
import { DriveAttachPicker } from "./DriveAttachPicker.tsx";
import { showRoute } from "../lib/surfaces.ts";
import { usePressed } from "../lib/pressed.ts";
import { Alert } from "./Alert.tsx";

function fileSize(bytes: number) {
  return bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.ceil(bytes / 1024)} KiB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
export function MailAttachments({
  model,
  editable = false,
  disabled = false,
  quietError = false,
}: {
  model: AttachmentsModel;
  editable?: boolean;
  disabled?: boolean;
  /** The reader already shows one error with Try again for the whole conversation. */
  quietError?: boolean;
}) {
  const picking = useSignal(false);
  const pressed = usePressed();
  const busy = (name: string) => pressed.busy(name, model.busy.value) || undefined;
  async function choose(file: File | undefined) {
    if (!file || disabled || model.busy.peek()) return;
    await pressed.press("upload", () =>
      model.uploadFile(async () => {
        if (file.size > MAX_ATTACHMENT_BYTES)
          throw new ApiError(413, "attachment_too_large", EMAIL_ATTACHMENT_LIMIT);
        const bytes = new Uint8Array(await file.arrayBuffer());
        return {
          filename: file.name,
          type: file.type || "application/octet-stream",
          content: bytes,
        };
      }),
    );
  }
  async function download(id: string, filename: string, type: string) {
    const bytes = await model.read(id);
    if (!bytes) return;
    // Download as opaque bytes. Mail attachments never execute or render inline.
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = displayFileName(filename, type);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const heading = (
    <span class="attachment-heading">
      <strong>
        <Paperclip size={15} /> Attachments
      </strong>
      <span>
        {model.files.value.length} {model.files.value.length === 1 ? "file" : "files"}
        {!editable && <ChevronDown class="attachment-chevron" size={15} aria-hidden="true" />}
      </span>
    </span>
  );
  const rows = (
    <For each={model.files}>
      {(file) => (
        <div class="attachment-row">
          <button
            class="attachment-download"
            type="button"
            disabled={model.busy.value}
            aria-busy={busy(`download-${file.id}`)}
            onClick={() =>
              void pressed.press(`download-${file.id}`, () =>
                download(file.id, file.filename, file.type),
              )
            }
            aria-label={`Download ${displayFileName(file.filename, file.type)}`}
          >
            <Download size={16} />
            <span>
              <strong>{displayFileName(file.filename, file.type)}</strong>
              <small>
                {fileSize(file.size)}
                {file.disposition === "inline" ? " · embedded file" : ""}
              </small>
            </span>
          </button>
          <Show when={() => !editable && showRoute("/app/drive")}>
            <button
              class="icon-button has-tip"
              type="button"
              aria-label={`Save ${displayFileName(file.filename, file.type)} to Drive`}
              data-tip="Save to Drive"
              disabled={model.busy.value || model.status.value !== "ready"}
              aria-busy={busy(`drive-${file.id}`)}
              onClick={() =>
                void pressed.press(`drive-${file.id}`, () =>
                  model.saveToDrive(file.id, displayFileName(file.filename, file.type), () =>
                    crypto.randomUUID(),
                  ),
                )
              }
            >
              <HardDrive size={16} />
            </button>
          </Show>
          <Show when={() => editable}>
            <button
              class="icon-button has-tip"
              type="button"
              aria-label={`Remove ${displayFileName(file.filename, file.type)}`}
              data-tip="Remove"
              disabled={disabled || model.busy.value || model.status.value !== "ready"}
              aria-busy={busy(`remove-${file.id}`)}
              onClick={() => void pressed.press(`remove-${file.id}`, () => model.remove(file.id))}
            >
              <X size={16} />
            </button>
          </Show>
        </div>
      )}
    </For>
  );
  return (
    <section class="mail-attachments" aria-label="Message attachments">
      {editable ? (
        <>
          <Show when={() => model.files.value.length > 0 || model.status.value === "error"}>
            {heading}
          </Show>
          {rows}
        </>
      ) : (
        // Received files stay folded until the reader asks for them.
        <Show when={() => model.files.value.length > 0}>
          <details class="attachment-group">
            <summary>{heading}</summary>
            {rows}
          </details>
        </Show>
      )}
      <Show when={() => editable}>
        {/* Same words and weight as the composer's Attach files before the first save. */}
        <label class="attachment-picker" aria-busy={busy("upload")} title={EMAIL_ATTACHMENT_LIMIT}>
          <Paperclip size={15} />
          Attach files
          <input
            aria-label="Attach a file"
            // The composer's Attach files button opens this picker; the label itself is hidden there.
            tabIndex={editable ? -1 : undefined}
            type="file"
            disabled={disabled || model.busy.value || model.status.value !== "ready"}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              void choose(file);
            }}
          />
        </label>
        {showRoute("/app/drive") && (
          <button
            class="attachment-picker"
            type="button"
            aria-expanded={picking.value}
            disabled={disabled || model.status.value !== "ready"}
            onClick={() => (picking.value = !picking.value)}
          >
            <HardDrive size={15} /> Attach from Drive
          </button>
        )}
        <Show when={picking}>
          <DriveAttachPicker
            disabled={disabled || model.busy.value || model.status.value !== "ready"}
            onClose={() => (picking.value = false)}
            onPick={(item) =>
              model
                .attachFromDrive(item, () => crypto.randomUUID())
                .then((done) => done && (picking.value = false))
            }
          />
        </Show>
        {/* The limit matters once files are on the message; until then it waits in the tooltip. */}
        <Show when={() => model.files.value.length > 0}>
          <p class="form-help">{EMAIL_ATTACHMENT_LIMIT}</p>
        </Show>
      </Show>
      <Show when={model.notice}>
        {(message) => (
          <p class="form-help" role="status">
            {message}
          </p>
        )}
      </Show>
      <Show when={() => !quietError && model.error.value}>
        {(message) => <Alert>{message}</Alert>}
      </Show>
      <Show when={model.canRetryUpload}>
        <button
          class="text-button"
          type="button"
          disabled={disabled || model.busy.value}
          aria-busy={busy("retry")}
          onClick={() => void pressed.press("retry", () => model.retryUpload())}
        >
          Retry upload
        </button>
      </Show>
      <Show when={() => !quietError && model.status.value === "error"}>
        <button
          class="text-button"
          type="button"
          disabled={model.busy.value}
          onClick={() => void model.reload()}
        >
          Refresh files
        </button>
      </Show>
    </section>
  );
}
