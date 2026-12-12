import { ApiError } from "../../../src/core/api/client.ts";
import {
  ARCHIVE_SELECTION_LIMITS,
  archiveSourcePath,
  type ArchiveFilePort,
} from "../../../src/core/archive-selection.ts";
import { PORTABLE_V2_LIMITS } from "../../../src/core/contracts/mail-archive-v2.ts";

export interface NativeArchiveOwnedFile {
  size: number;
  lastModified: number;
  stat(): { size: number; lastModified: number };
  read(start: number, end: number): Promise<Uint8Array>;
  dispose(): Promise<void>;
}
export interface NativeArchivePickedFile {
  filename: string;
  size: number;
  lastModified: number;
  copy(): Promise<NativeArchiveOwnedFile>;
  /** Only the picker-created cache copy, never the user's document. */
  dispose(): Promise<void>;
}
export interface NativeArchiveSelection {
  files: ArchiveFilePort;
  filename: string;
  size: number;
  dispose(): Promise<void>;
}
const unavailable = () =>
  new ApiError(
    409,
    "archive_source_changed",
    "The selected MBOX changed or became unavailable. Select and review it again.",
  );
const cancelled = () =>
  Object.assign(new Error("Archive selection was stopped."), { name: "AbortError" });

/** Keeps file bytes out of signals/recovery. Each caller owns one selection;
 * a late picker/copy result cannot become a new review after Stop or context loss. */
export function createNativeArchiveFiles(port: {
  pick(): Promise<NativeArchivePickedFile | null>;
}) {
  return {
    async pick(
      isCurrent: () => boolean,
      signal?: AbortSignal,
    ): Promise<NativeArchiveSelection | null> {
      const current = () => isCurrent() && !signal?.aborted;
      if (!current()) return null;
      const picked = await port.pick();
      if (!picked) return null;
      let owned: NativeArchiveOwnedFile | undefined;
      try {
        try {
          if (!current()) return null;
          archiveSourcePath(picked.filename);
          if (!/\.(mbox|mbx)$/i.test(picked.filename))
            throw new ApiError(
              422,
              "mbox_required",
              "Select one MBOX (.mbox or .mbx) file. Proton folders and portable archives use separate journeys.",
            );
          if (
            !Number.isSafeInteger(picked.size) ||
            picked.size < 1 ||
            picked.size > PORTABLE_V2_LIMITS.logicalBytes ||
            !Number.isSafeInteger(picked.lastModified)
          )
            throw new ApiError(
              422,
              "archive_file_metadata",
              "The MBOX size or modification time could not be verified.",
            );
          owned = await picked.copy();
          if (!current()) {
            await owned.dispose();
            owned = undefined;
            return null;
          }
          if (
            owned.size !== picked.size ||
            !Number.isSafeInteger(owned.size) ||
            !Number.isSafeInteger(owned.lastModified)
          )
            throw unavailable();
        } finally {
          await picked.dispose();
        }
      } catch (caught) {
        await owned?.dispose();
        throw caught;
      }
      if (!owned) return null;
      if (!current()) {
        await owned.dispose();
        return null;
      }
      const file = owned;
      let disposed = false,
        reading = false,
        disposing: Promise<void> | undefined;
      const assertCurrent = () => {
        if (disposed || !current()) throw cancelled();
        const stat = file.stat();
        if (stat.size !== file.size || stat.lastModified !== file.lastModified) throw unavailable();
      };
      const dispose = () => {
        disposed = true;
        return (disposing ??= file.dispose());
      };
      // A private filesystem copy may have a new mtime. Expose the selected
      // document's exact reviewed timestamp, and separately fence copy metadata.
      const archive = {
        path: picked.filename,
        size: picked.size,
        lastModified: picked.lastModified,
        async read(start: number, end: number) {
          assertCurrent();
          if (reading)
            throw new ApiError(409, "archive_read_busy", "Finish the current archive read first.");
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            end < start ||
            end > file.size ||
            end - start > ARCHIVE_SELECTION_LIMITS.readBytes
          )
            throw new ApiError(
              422,
              "archive_read_bounds",
              "The archive read exceeds one bounded chunk.",
            );
          reading = true;
          try {
            const bytes = await file.read(start, end);
            assertCurrent();
            if (bytes.length !== end - start) throw unavailable();
            return new Uint8Array(bytes);
          } finally {
            reading = false;
          }
        },
      };
      return {
        filename: picked.filename,
        size: picked.size,
        files: {
          length: 1,
          get(index) {
            assertCurrent();
            return index === 0 ? archive : null;
          },
        },
        dispose,
      };
    },
  };
}

/** Only a settled fresh session and membership may admit a picked file to the
 * shared review. The caller must abort on Stop/background/authority replacement. */
export async function admitNativeArchiveSelection(
  selection: NativeArchiveSelection,
  options: {
    isCurrent: () => boolean;
    signal?: AbortSignal;
    refreshSession: () => Promise<boolean>;
    refreshOrganization: () => Promise<void>;
    ready: () => Promise<void>;
    inspect: (files: ArchiveFilePort) => Promise<boolean | null>;
  },
): Promise<boolean> {
  const current = () => options.isCurrent() && !options.signal?.aborted;
  let admitted = false,
    cleanup: Promise<void> | undefined;
  const dispose = () => (cleanup ??= selection.dispose());
  const abort = () => {
    void dispose().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    if (!current()) return false;
    if (!(await options.refreshSession()) || !current()) return false;
    await options.refreshOrganization();
    if (!current()) return false;
    await options.ready();
    if (!current()) return false;
    if (!(await options.inspect(selection.files)) || !current()) return false;
    admitted = true;
    return true;
  } finally {
    options.signal?.removeEventListener("abort", abort);
    if (!admitted) await dispose();
  }
}

/** Expo57's native picker copies one generated direct child into DocumentPicker.
 * A broad application-cache prefix is not deletion authority for other files. */
export function isNativeArchivePickerCopy(uri: string, cacheDirectory: string) {
  try {
    const root = new URL(cacheDirectory.endsWith("/") ? cacheDirectory : cacheDirectory + "/"),
      file = new URL(uri);
    const prefix = root.pathname + "DocumentPicker/";
    if (
      root.protocol !== "file:" ||
      file.protocol !== "file:" ||
      file.host !== root.host ||
      !file.pathname.startsWith(prefix) ||
      file.search ||
      file.hash
    )
      return false;
    const name = decodeURIComponent(file.pathname.slice(prefix.length));
    return !!name && name !== "." && name !== ".." && !/[\\/\0]/.test(name);
  } catch {
    return false;
  }
}

/** Expo57 copy is asynchronous. Keep the owned cache lease until the actual
 * copy settles, even if session disposal starts while it is in flight. */
export async function awaitNativeArchiveCopy(
  lease: { assertCurrent(): void; beforeDispose(close: () => void | Promise<void>): () => void },
  copy: () => Promise<void>,
) {
  lease.assertCurrent();
  const copying = copy();
  lease.beforeDispose(() => copying.catch(() => undefined));
  await copying;
  lease.assertCurrent();
}
