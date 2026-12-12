import { createModel, effect, signal } from "@preact/signals-core";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import * as contracts from "../contracts/attachments.ts";
import { downloadOriginalMessage } from "../contracts/mail-transfer.ts";
import { attachDriveFile, saveAttachmentToDrive } from "../contracts/drive.ts";

type Upload = {
  filename: string;
  type: string;
  content: Uint8Array;
  uploadId?: string;
};

/** Private bytes are returned only to the requesting platform, never cached in signals. */
export const AttachmentsModel = createModel((api: ApiClient, newId?: () => string) => {
  const files = signal<contracts.MailAttachment[]>([]),
    status = signal<"idle" | "loading" | "ready" | "error">("idle"),
    busy = signal(false),
    error = signal<string | null>(null),
    notice = signal(""),
    canRetryUpload = signal(false);
  const context = signal<string | null>(null),
    messageId = signal<string | null>(null);
  let generation = 0,
    controller = new AbortController(),
    readVersion = 0,
    // The last unconfirmed upload stays in memory only, so its exact ID can be retried.
    pendingUpload: { messageId: string; body: Upload } | null = null;
  // A Drive save keeps its request ID until confirmed, so saving again after a
  // lost receipt returns the same Drive file instead of a copy.
  const driveSaves = new Map<string, string>(),
    driveAttaches = new Map<string, string>();
  const unconfirmedReceipt = "File operation was not confirmed. Refresh files before retrying.",
    unconfirmedUpload = "File upload was not confirmed. Retry upload to finish it safely.";
  function forgetUpload() {
    pendingUpload = null;
    canRetryUpload.value = false;
  }
  const current = (version: number) => version === generation && !controller.signal.aborted;
  function reset(key: string | null, id: string | null) {
    generation++;
    readVersion++;
    controller.abort();
    controller = new AbortController();
    files.value = [];
    status.value = "idle";
    busy.value = false;
    error.value = null;
    notice.value = "";
    forgetUpload();
    context.value = key;
    messageId.value = id;
  }
  effect(() => () => {
    generation++;
    controller.abort();
    pendingUpload = null;
  });
  async function reload() {
    const key = context.peek(),
      id = messageId.peek(),
      version = generation,
      read = ++readVersion;
    if (!key || !id) return false;
    status.value = "loading";
    error.value = null;
    try {
      const result = await api.call(contracts.listAttachments, {
        params: { id },
        signal: controller.signal,
      });
      if (!current(version) || read !== readVersion) return false;
      files.value = result.attachments;
      status.value = "ready";
      if (notice.peek() === unconfirmedReceipt)
        notice.value = "Files refreshed. Review the list before retrying.";
      else if (notice.peek() === unconfirmedUpload)
        notice.value = "Files refreshed. If the file is missing, retry the upload.";
      return true;
    } catch (caught) {
      if (current(version) && read === readVersion) {
        status.value = "error";
        error.value = errorMessage(caught);
      }
      return false;
    }
  }
  async function mutate(
    write: (id: string, signal: AbortSignal) => Promise<unknown>,
    receipt: string,
    retry = false,
  ) {
    const id = messageId.peek(),
      version = generation;
    if (!context.peek() || !id || busy.peek() || (status.peek() !== "ready" && !retry))
      return false;
    if (!retry) forgetUpload();
    busy.value = true;
    error.value = null;
    notice.value = "";
    try {
      await write(id, controller.signal);
      if (!current(version)) return false;
      forgetUpload();
      notice.value = receipt;
      // A confirmed write remains confirmed if the subsequent list is unavailable.
      await reload();
      return current(version);
    } catch (caught) {
      if (current(version)) {
        error.value = errorMessage(caught);
        if (caught instanceof ApiError && (caught.status === 0 || caught.status >= 500)) {
          status.value = "error";
          canRetryUpload.value = Boolean(pendingUpload);
          notice.value = pendingUpload ? unconfirmedUpload : unconfirmedReceipt;
        } else forgetUpload();
      }
      return false;
    } finally {
      if (current(version)) busy.value = false;
    }
  }
  function sendUpload(id: string, { content, ...query }: Upload, signal: AbortSignal) {
    return api.call(contracts.uploadAttachmentContent, {
      params: { id },
      headers: {
        [contracts.ATTACHMENT_METADATA_HEADER]: encodeURIComponent(JSON.stringify(query)),
      },
      body: content,
      signal,
    });
  }
  function attach(id: string, input: Upload, signal: AbortSignal) {
    const body = newId ? { ...input, uploadId: newId() } : input;
    if (newId) pendingUpload = { messageId: id, body };
    return sendUpload(id, body, signal);
  }
  /** Resolves true once this model lists `id`'s files; false if it moves on or fails. */
  function listed(id: string, timeout = 30_000) {
    return new Promise<boolean>((resolve) => {
      let done = false,
        stop: (() => void) | undefined;
      const finish = (value: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        queueMicrotask(() => stop?.());
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), timeout);
      stop = effect(() => {
        const current = messageId.value,
          state = status.value;
        if (current === id && state === "ready") finish(true);
        else if ((current && current !== id) || (current === id && state === "error"))
          finish(false);
      });
    });
  }
  /**
   * Forward carries the original's files: once `draftId` is this model's
   * saved draft, the server copies them onto it. A retry returns the copies
   * already made.
   */
  async function copyFrom(draftId: string, fromMailId: string, attachmentIds: readonly string[]) {
    if (!attachmentIds.length || !(await listed(draftId))) return false;
    const count = attachmentIds.length;
    return mutate(
      (id, signal) =>
        api.call(contracts.copyAttachments, {
          params: { id },
          body: { fromMailId, attachmentIds: [...attachmentIds] },
          signal,
        }),
      count === 1 ? "Attached the original's file." : `Attached the original's ${count} files.`,
    );
  }
  return {
    files,
    status,
    busy,
    error,
    notice,
    canRetryUpload,
    context,
    messageId,
    setContext(key: string | null, id: string | null) {
      if (key === context.peek() && id === messageId.peek()) return;
      reset(key, id);
      if (key && id) void reload();
    },
    reload,
    upload(input: Upload) {
      return mutate((id, signal) => attach(id, input, signal), "File attached to this draft.");
    },
    uploadFile(read: () => Promise<Upload>) {
      return mutate(async (id, signal) => {
        const body = await read();
        if (signal.aborted) throw new Error("File selection was cancelled.");
        return attach(id, body, signal);
      }, "File attached to this draft.");
    },
    /** Repeats only the exact unconfirmed upload; the server returns its committed file. */
    retryUpload() {
      const upload = pendingUpload;
      if (!upload || upload.messageId !== messageId.peek()) return Promise.resolve(false);
      return mutate(
        (id, signal) => sendUpload(id, upload.body, signal),
        "File attached to this draft.",
        true,
      );
    },
    /** Copies a file into the member's own Drive space on the server. */
    saveToDrive(attachmentId: string, filename: string, newId: () => string) {
      const requestId = driveSaves.get(attachmentId) ?? newId();
      driveSaves.set(attachmentId, requestId);
      return mutate(async (id, signal) => {
        await api.call(saveAttachmentToDrive, {
          body: { space: "personal", parentId: null, requestId, mailId: id, attachmentId },
          signal,
        });
        driveSaves.delete(attachmentId);
      }, `Saved ${filename} to My files in Drive.`);
    },
    /** Copies a Drive file onto this draft on the server; attaching the same
     * file again after a lost receipt returns the attachment already made. */
    attachFromDrive(item: { id: string; name: string }, newId: () => string) {
      return mutate(async (id, signal) => {
        const key = `${id}:${item.id}`,
          uploadId = driveAttaches.get(key) ?? newId();
        driveAttaches.set(key, uploadId);
        await api.call(attachDriveFile, {
          params: { id: item.id },
          body: { mailId: id, uploadId },
          signal,
        });
        driveAttaches.delete(key);
      }, `Attached ${item.name} from Drive.`);
    },
    copyFrom,
    /**
     * Forward with files: when the original has any, `save` stores the new
     * message as a draft (returning its ID) and the files are copied onto it.
     * An original without files saves nothing.
     */
    async carryForward(fromMailId: string, save: () => Promise<string | null>) {
      let ids: string[];
      try {
        const { attachments } = await api.call(contracts.listAttachments, {
          params: { id: fromMailId },
        });
        ids = attachments.map((file) => file.id);
      } catch {
        // The forward still works without them; Attach files remains available.
        return false;
      }
      if (!ids.length) return false;
      const draftId = await save();
      return draftId ? copyFrom(draftId, fromMailId, ids) : false;
    },
    remove(attachmentId: string) {
      return mutate(
        (id, signal) =>
          api.call(contracts.removeAttachment, { params: { id, attachmentId }, signal }),
        "File removed from this draft.",
      );
    },
    async read(attachmentId: string) {
      const id = messageId.peek(),
        version = generation;
      if (!context.peek() || !id || busy.peek()) return null;
      busy.value = true;
      error.value = null;
      try {
        // Exact bytes, not base64 JSON (a third larger and decoded on the main thread).
        const bytes = await api.call(contracts.downloadAttachmentContent, {
          params: { id, attachmentId },
          signal: controller.signal,
        });
        return current(version) ? bytes : null;
      } catch (caught) {
        if (current(version)) error.value = errorMessage(caught);
        return null;
      } finally {
        if (current(version)) busy.value = false;
      }
    },
    async readOriginal() {
      const id = messageId.peek(),
        version = generation;
      if (!context.peek() || !id || busy.peek()) return null;
      busy.value = true;
      error.value = null;
      try {
        const bytes = await api.call(downloadOriginalMessage, {
          params: { id },
          signal: controller.signal,
        });
        return current(version) ? bytes : null;
      } catch (caught) {
        if (current(version)) error.value = errorMessage(caught);
        return null;
      } finally {
        if (current(version)) busy.value = false;
      }
    },
  };
});
export type AttachmentsModel = InstanceType<typeof AttachmentsModel>;
