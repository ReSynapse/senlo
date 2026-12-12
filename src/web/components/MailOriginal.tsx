import type { AttachmentsModel } from "../../core/models/attachments.ts";
import { usePressed } from "../lib/pressed.ts";

/** Only shortened messages offer the preserved original: it is the one way to read the rest. */
export function MailOriginal({ model }: { model: AttachmentsModel }) {
  const pressed = usePressed();
  async function download() {
    const bytes = await model.readOriginal();
    if (!bytes) return;
    const url = URL.createObjectURL(
      new Blob([new Uint8Array(bytes)], { type: "application/octet-stream" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "original.eml";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return (
    <section aria-label="Preserved original message" class="mt-4 text-sm">
      <p class="form-help">This message is shortened here.</p>
      <button
        type="button"
        class="text-button"
        disabled={model.busy.value}
        aria-busy={pressed.busy("download", model.busy.value) || undefined}
        onClick={() => void pressed.press("download", () => download())}
      >
        Download full message
      </button>
    </section>
  );
}
