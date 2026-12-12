import { computed, createModel, effect, signal, type ReadonlySignal } from "@preact/signals-core";
import { ApiError, errorMessage } from "../api/client.ts";
import {
  attachmentFilename,
  attachmentType,
  attachmentPayloadBytes,
  EMAIL_ATTACHMENT_LIMIT,
  MAX_EMAIL_BYTES,
  MAX_SEND_ATTACHMENTS,
} from "../contracts/attachments.ts";
import { displayFileName } from "../mail-file-metadata.ts";
import type { AttachmentsModel } from "./attachments.ts";

export interface NativeSelectedFile {
  filename: string;
  type: string;
  size: number;
  read(): Promise<Uint8Array>;
  dispose(): Promise<void>;
}
export interface NativeSharedFile {
  share(isCurrent: () => boolean): Promise<void>;
  dispose(): Promise<void>;
}
/** Native APIs live behind this port. Handles and file contents never enter signals or recovery. */
export interface NativeFilesPort {
  pick(isCurrent: () => boolean): Promise<NativeSelectedFile | null>;
  stage(filename: string, content: string | Uint8Array): Promise<NativeSharedFile>;
}
export const unavailableNativeFiles: NativeFilesPort = {
  async pick() {
    throw new ApiError(503, "native_unavailable", "Native file selection is unavailable.");
  },
  async stage() {
    throw new ApiError(503, "native_unavailable", "Native file sharing is unavailable.");
  },
};

export const NativeFilesModel = createModel(
  (files: AttachmentsModel, port: NativeFilesPort, editable?: ReadonlySignal<boolean>) => {
    const working = signal(false),
      error = signal<string | null>(null),
      notice = signal("");
    const busy = computed(() => working.value || files.busy.value);
    let generation = 0,
      closed = false;
    function invalidate() {
      generation++;
      working.value = false;
      error.value = null;
      notice.value = "";
    }
    effect(() => {
      void files.context.value;
      void files.messageId.value;
      invalidate();
    });
    effect(() => () => {
      closed = true;
      invalidate();
    });
    const current = (version: number) =>
      !closed && version === generation && Boolean(files.context.peek() && files.messageId.peek());
    async function run(
      task: (
        isCurrent: () => boolean,
        retain: <T extends { dispose(): Promise<void> }>(handle: T) => T,
      ) => Promise<boolean>,
    ) {
      if (closed || busy.peek() || !files.context.peek() || !files.messageId.peek()) return false;
      const version = generation,
        owned = new Set<{ dispose(): Promise<void> }>();
      working.value = true;
      error.value = null;
      notice.value = "";
      const retain = <T extends { dispose(): Promise<void> }>(handle: T) => {
        owned.add(handle);
        return handle;
      };
      let succeeded = false;
      try {
        succeeded = await task(() => current(version), retain);
      } catch (caught) {
        if (current(version)) error.value = errorMessage(caught);
      } finally {
        // Native reads and share sheets may still be using their files after
        // context cancellation. The operation releases them only after settling.
        for (const handle of owned) {
          try {
            await handle.dispose();
          } catch {
            succeeded = false;
            if (current(version))
              error.value =
                "A temporary file could not be removed. Restart the app to retry cleanup.";
          }
        }
        if (current(version)) working.value = false;
      }
      return succeeded && current(version);
    }
    return {
      busy,
      error,
      notice,
      pick() {
        if (closed) return Promise.resolve(false);
        if (!editable?.peek() || files.status.peek() !== "ready") {
          error.value = "Save this draft and refresh its files before attaching a file.";
          return Promise.resolve(false);
        }
        return run(async (isCurrent, retain) => {
          const selected = await port.pick(isCurrent);
          if (!selected) {
            if (isCurrent()) notice.value = "File selection cancelled.";
            return false;
          }
          retain(selected);
          if (!isCurrent() || !editable.peek()) return false;
          const filename = attachmentFilename.parse(selected.filename),
            type = attachmentType.parse(selected.type);
          if (!Number.isSafeInteger(selected.size) || selected.size < 0)
            throw new ApiError(422, "file_size_unknown", "This file's size could not be verified.");
          const currentFiles = files.files.peek();
          const total = currentFiles.reduce(
            (sum, file) => sum + attachmentPayloadBytes(file.size),
            0,
          );
          if (
            currentFiles.length >= MAX_SEND_ATTACHMENTS ||
            total + attachmentPayloadBytes(selected.size) > MAX_EMAIL_BYTES
          )
            throw new ApiError(413, "attachment_too_large", EMAIL_ATTACHMENT_LIMIT);
          return files.uploadFile(async () => {
            const content = await selected.read();
            if (!isCurrent() || !editable.peek())
              throw new ApiError(422, "file_cancelled", "File selection was cancelled.");
            if (content.byteLength !== selected.size)
              throw new ApiError(422, "file_changed", "The selected file changed.");
            return { filename, type, content };
          });
        });
      },
      share(attachmentId: string) {
        return run(async (isCurrent, retain) => {
          const bytes = await files.read(attachmentId);
          if (!isCurrent() || !bytes) return false;
          const file = files.files.peek().find((file) => file.id === attachmentId);
          const staged = retain(
            await port.stage(displayFileName(file?.filename ?? "attachment", file?.type), bytes),
          );
          if (!isCurrent()) return false;
          await staged.share(isCurrent);
          if (isCurrent())
            notice.value =
              "File sharing finished. Keep a saved copy only if you chose a destination.";
          return isCurrent();
        });
      },
      shareOriginal() {
        return run(async (isCurrent, retain) => {
          const bytes = await files.readOriginal();
          if (!isCurrent() || !bytes) return false;
          const staged = retain(await port.stage("original.eml", bytes));
          if (!isCurrent()) return false;
          await staged.share(isCurrent);
          if (isCurrent()) notice.value = "Original message sharing finished.";
          return isCurrent();
        });
      },
    };
  },
);
export type NativeFilesModel = InstanceType<typeof NativeFilesModel>;
