import { computed, createModel, effect, signal } from "@preact/signals-core";
import { withoutBidiControls } from "../mail-file-metadata.ts";
import { ApiError, errorMessage, type ApiClient } from "../api/client.ts";
import * as contracts from "../contracts/drive.ts";

type Crumb = { id: string; name: string };
type Upload = {
  name: string;
  type: string;
  bytes: Uint8Array;
  requestId: string;
  space: contracts.DriveSpace;
  parentId: string | null;
  /** Set for a new version of an existing file. */
  itemId?: string;
};
type Versions = { item: contracts.DriveItem; versions: contracts.DriveVersion[] };

/** Hex SHA-256 with WebCrypto, available in browsers, Workers and Expo. */
async function sha256(bytes: Uint8Array) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Drive for the active workspace: one folder of one space at a time, that
 * space's Trash, or name matches across the space. File bytes are handed to the platform for saving and never
 * kept in signals. An upload whose receipt is lost keeps its request ID in
 * memory, so Retry finishes the same file instead of creating a second one.
 */
export const DriveModel = createModel((api: ApiClient, newId: () => string) => {
  const space = signal<contracts.DriveSpace>("personal"),
    folderId = signal<string | null>(null),
    trash = signal(false),
    /** A name search across the space; empty shows the open folder. */
    query = signal(""),
    items = signal<contracts.DriveItem[]>([]),
    path = signal<Crumb[]>([]),
    status = signal<"idle" | "loading" | "ready" | "error">("idle"),
    busy = signal(false),
    error = signal<string | null>(null),
    notice = signal(""),
    retryable = signal<string | null>(null),
    moving = signal<contracts.DriveItem | null>(null),
    /** The file whose versions are open, with its kept versions. */
    versions = signal<Versions | null>(null);
  let generation = 0,
    controller = new AbortController(),
    pending: Upload | null = null;
  effect(() => () => {
    generation++;
    controller.abort();
    pending = null;
  });
  const current = (version: number) => version === generation && !controller.signal.aborted;

  async function load() {
    generation++;
    controller.abort();
    controller = new AbortController();
    const version = generation;
    status.value = "loading";
    error.value = null;
    try {
      const search = query.peek().trim();
      if (search && !trash.peek()) {
        const result = await api.call(contracts.searchDrive, {
          query: { space: space.peek(), q: search },
          signal: controller.signal,
        });
        if (!current(version)) return;
        items.value = result.items;
        path.value = [];
      } else if (trash.peek()) {
        const result = await api.call(contracts.listDriveTrash, {
          query: { space: space.peek() },
          signal: controller.signal,
        });
        if (!current(version)) return;
        items.value = result.items;
        path.value = [];
      } else {
        const result = await api.call(contracts.listDrive, {
          query: { space: space.peek(), parentId: folderId.peek() ?? undefined },
          signal: controller.signal,
        });
        if (!current(version)) return;
        items.value = result.items;
        path.value = result.path;
      }
      status.value = "ready";
    } catch (caught) {
      if (!current(version)) return;
      // A folder that vanished (trashed elsewhere) falls back to the space root.
      if (caught instanceof ApiError && caught.status === 404 && folderId.peek()) {
        folderId.value = null;
        notice.value = "That folder is no longer available.";
        return load();
      }
      status.value = "error";
      error.value = errorMessage(caught);
    }
  }

  function open(next: { space?: contracts.DriveSpace; folderId?: string | null; trash?: boolean }) {
    query.value = "";
    if (next.space !== undefined && next.space !== space.peek()) {
      space.value = next.space;
      folderId.value = null;
    }
    if (next.folderId !== undefined) folderId.value = next.folderId;
    trash.value = next.trash ?? false;
    notice.value = "";
    return load();
  }

  /** Runs one write; a confirmed write stays confirmed if the refresh fails. */
  async function write(run: () => Promise<unknown>, receipt: string) {
    if (busy.peek()) return false;
    busy.value = true;
    error.value = null;
    notice.value = "";
    try {
      await run();
      notice.value = receipt;
      await load();
      return true;
    } catch (caught) {
      error.value = errorMessage(caught);
      return false;
    } finally {
      busy.value = false;
    }
  }

  function placement() {
    return { space: space.peek(), parentId: folderId.peek(), requestId: newId() };
  }

  /** Declares then sends one upload. A retry repeats the same request in the
   * folder it started in, wherever the user is now. */
  async function sendUpload(upload: Upload) {
    const digest = { size: upload.bytes.length, sha256: await sha256(upload.bytes) };
    const declared = upload.itemId
      ? await api.call(contracts.createDriveVersion, {
          params: { id: upload.itemId },
          body: { requestId: upload.requestId, ...digest },
        })
      : await api.call(contracts.createDriveFile, {
          body: {
            space: upload.space,
            parentId: upload.parentId,
            requestId: upload.requestId,
            name: upload.name,
            type: upload.type,
            ...digest,
          },
        });
    await api.call(contracts.uploadDriveContent, {
      params: { id: declared.uploadId },
      body: new Uint8Array(upload.bytes),
    });
    if (upload.itemId && versions.peek()?.item.id === upload.itemId)
      await loadVersions(versions.peek()!.item);
  }

  async function send(upload: Upload) {
    const done = await write(() => sendUpload(upload), `Uploaded ${upload.name}.`);
    if (done) {
      pending = null;
      retryable.value = null;
    } else retryable.value = upload.name;
    return done;
  }

  function upload(file: { name: string; type: string; bytes: Uint8Array }, itemId?: string) {
    if (file.bytes.length > contracts.MAX_DRIVE_UPLOAD_BYTES) {
      error.value = "Files can be at most 25 MiB for now.";
      return Promise.resolve(false);
    }
    pending = {
      ...file,
      // The server stores names without bidi controls; notices match it.
      name: withoutBidiControls(file.name),
      requestId: newId(),
      space: space.peek(),
      parentId: folderId.peek(),
      ...(itemId ? { itemId } : {}),
    };
    retryable.value = null;
    return send(pending);
  }

  function retryUpload() {
    return pending ? send(pending) : Promise.resolve(false);
  }

  async function loadVersions(item: contracts.DriveItem) {
    try {
      const result = await api.call(contracts.listDriveVersions, { params: { id: item.id } });
      versions.value = { item, versions: result.versions };
    } catch (caught) {
      error.value = errorMessage(caught);
    }
  }

  return {
    space,
    folderId,
    trash,
    query,
    searching: computed(() => query.value.trim() !== "" && !trash.value),
    items,
    path,
    status,
    busy,
    error,
    notice,
    /** Name of an upload that did not finish; Retry sends the same request. */
    retryable,
    isEmpty: computed(() => status.value === "ready" && items.value.length === 0),
    load,
    open,
    /** Searches the open space by name; an empty query returns to the folder. */
    search(text: string) {
      query.value = text;
      trash.value = false;
      notice.value = "";
      return load();
    },
    upload,
    retryUpload,
    createFolder: (name: string) =>
      write(
        () => api.call(contracts.createDriveFolder, { body: { ...placement(), name } }),
        `Created ${name}.`,
      ),
    rename: (id: string, name: string) =>
      write(
        () => api.call(contracts.updateDriveItem, { params: { id }, body: { name } }),
        `Renamed to ${name}.`,
      ),
    versions,
    openVersions: (item: contracts.DriveItem) => loadVersions(item),
    closeVersions: () => (versions.value = null),
    /** Uploads bytes as the newest version of the open file. */
    uploadVersion: (file: { name: string; type: string; bytes: Uint8Array }) => {
      const open = versions.peek();
      return open
        ? upload({ ...file, name: open.item.name }, open.item.id)
        : Promise.resolve(false);
    },
    async restoreVersion(version: contracts.DriveVersion) {
      const open = versions.peek();
      if (!open) return false;
      const done = await write(
        () =>
          api.call(contracts.restoreDriveVersion, {
            params: { id: open.item.id, versionId: version.id },
          }),
        "Restored an earlier version.",
      );
      if (done) await loadVersions(open.item);
      return done;
    },
    downloadVersion: (version: contracts.DriveVersion) =>
      api.call(contracts.downloadDriveVersion, {
        params: { id: versions.peek()!.item.id, versionId: version.id },
      }),
    /** The item picked to move; the user then opens its destination folder. */
    moving,
    /** Moves stay within the item's space and never into the item itself. */
    canMoveHere: computed(() => {
      const item = moving.value,
        here = folderId.value,
        inTrash = trash.value || query.value.trim() !== "",
        current = space.value,
        crumbs = path.value;
      return Boolean(
        item &&
        !inTrash &&
        item.space === current &&
        item.parentId !== here &&
        item.id !== here &&
        !crumbs.some((crumb) => crumb.id === item.id),
      );
    }),
    async moveHere() {
      const item = moving.peek(),
        parentId = folderId.peek();
      if (!item) return false;
      const done = await write(
        () => api.call(contracts.updateDriveItem, { params: { id: item.id }, body: { parentId } }),
        `Moved ${item.name}.`,
      );
      if (done) moving.value = null;
      return done;
    },
    moveToTrash: (item: contracts.DriveItem) =>
      write(
        () => api.call(contracts.trashDriveItem, { params: { id: item.id } }),
        `Moved ${item.name} to Trash.`,
      ),
    restore: (item: contracts.DriveItem) =>
      write(
        () => api.call(contracts.restoreDriveItem, { params: { id: item.id } }),
        `Restored ${item.name}.`,
      ),
    deleteForever: (item: contracts.DriveItem) =>
      write(
        () => api.call(contracts.deleteDriveItem, { params: { id: item.id } }),
        `Deleted ${item.name} forever.`,
      ),
    /** Exact bytes for the platform to save; never stored in a signal. */
    download: (item: contracts.DriveItem) =>
      api.call(contracts.downloadDriveFile, { params: { id: item.id } }),
  };
});

export type DriveModel = InstanceType<typeof DriveModel>;
