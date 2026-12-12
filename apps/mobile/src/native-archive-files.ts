import * as DocumentPicker from "expo-document-picker";
import { Directory, File, FileMode, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";
import { ApiError } from "../../../src/core/api/client.ts";
import {
  awaitNativeArchiveCopy,
  createNativeArchiveFiles,
  isNativeArchivePickerCopy,
} from "./native-archive-selection";

export type NativeArchiveCache = {
  directory: string;
  assertCurrent(): void;
  beforeDispose(close: () => void | Promise<void>): () => void;
  dispose(): Promise<void>;
};
export type ReserveNativeArchiveCache = (
  kind: "source" | "share",
  signal?: AbortSignal,
) => Promise<NativeArchiveCache>;
function removePicker(file: File) {
  if (isNativeArchivePickerCopy(file.uri, Paths.cache.uri) && file.exists) file.delete();
}
/** The SQLite-backed session owns each cache lease. Never sweep another
 * operation's directory; originals remain borrowed and are never removed. */
export function createNativeMboxFiles(reserveCache: ReserveNativeArchiveCache) {
  return {
    pick(isCurrent: () => boolean, signal?: AbortSignal) {
      return createNativeArchiveFiles({
        async pick() {
          const result = await DocumentPicker.getDocumentAsync({
            copyToCacheDirectory: true,
            multiple: false,
            type: "*/*",
          });
          if (result.canceled) return null;
          const selected = result.assets[0];
          if (!selected)
            throw new ApiError(422, "archive_file_missing", "No MBOX file was selected.");
          const original = new File(selected.uri),
            size = original.size,
            cacheModified = original.lastModified ?? Number.NaN,
            lastModified = selected.lastModified;
          const unchanged = () => {
            if (
              !original.exists ||
              original.size !== size ||
              original.lastModified !== cacheModified ||
              !Number.isSafeInteger(cacheModified)
            )
              throw new ApiError(
                409,
                "archive_source_changed",
                "The picked MBOX changed before it could be copied. Select it again.",
              );
          };
          return {
            filename: selected.name,
            size,
            lastModified,
            async dispose() {
              removePicker(original);
            },
            async copy() {
              const lease = await reserveCache("source", signal);
              try {
                lease.assertCurrent();
                if (!isCurrent() || signal?.aborted)
                  throw new Error("Archive selection was stopped.");
                const file = new File(new Directory(lease.directory), "selection.mbox");
                unchanged();
                await awaitNativeArchiveCopy(lease, () => original.copy(file));
                if (!isCurrent() || signal?.aborted)
                  throw new Error("Archive selection was stopped.");
                unchanged();
                lease.assertCurrent();
                const size = file.size,
                  lastModified = file.lastModified ?? Number.NaN;
                if (!Number.isSafeInteger(lastModified))
                  throw new Error("Archive copy time is unavailable.");
                const handle = file.open(FileMode.ReadOnly);
                let closed = false;
                const close = () => {
                  if (!closed) {
                    handle.close();
                    closed = true;
                  }
                };
                lease.beforeDispose(close);
                return {
                  size,
                  lastModified,
                  stat() {
                    lease.assertCurrent();
                    return {
                      size: file.exists ? file.size : -1,
                      lastModified: file.lastModified ?? Number.NaN,
                    };
                  },
                  async read(start: number, end: number) {
                    lease.assertCurrent();
                    if (closed) throw new Error("Archive file is closed.");
                    handle.offset = start;
                    const bytes = handle.readBytes(end - start);
                    lease.assertCurrent();
                    return bytes;
                  },
                  async dispose() {
                    try {
                      close();
                    } finally {
                      await lease.dispose();
                    }
                  },
                };
              } catch (caught) {
                await lease.dispose();
                throw caught;
              }
            },
          };
        },
      }).pick(isCurrent, signal);
    },
  };
}

/** A bounded opaque share, with its own lease outside attachment storage. OS
 * copies already saved/shared cannot be recalled by the app. */
export async function shareNativeArchiveRecord(
  bytes: Uint8Array,
  isCurrent: () => boolean,
  reserveCache: ReserveNativeArchiveCache,
  signal?: AbortSignal,
) {
  if (!isCurrent() || signal?.aborted) return false;
  const lease = await reserveCache("share", signal);
  try {
    lease.assertCurrent();
    if (!isCurrent() || signal?.aborted) return false;
    const file = new File(new Directory(lease.directory), "source-record.json");
    file.create();
    file.write(bytes);
    if (!(await Sharing.isAvailableAsync()))
      throw new ApiError(503, "sharing_unavailable", "Sharing is unavailable on this device.");
    lease.assertCurrent();
    if (!isCurrent() || signal?.aborted) return false;
    const sharing = Sharing.shareAsync(file.uri, {
      mimeType: "application/json",
      dialogTitle: "Save source review record",
    });
    lease.beforeDispose(() => sharing.catch(() => undefined));
    await sharing;
    lease.assertCurrent();
    return isCurrent() && !signal?.aborted;
  } finally {
    await lease.dispose();
  }
}
