/** Borrow the native FileList; do not expand a large folder into a JS array/map.
 * Callers keep their selection alive until cancellation/disposal. */
import type { ArchiveFilePort } from "../core/archive-selection.ts";
import { ARCHIVE_SELECTION_LIMITS } from "../core/archive-selection.ts";
export function browserArchiveFiles(
  files: FileList,
  options: { flattenDirectory?: boolean; signal?: AbortSignal } = {},
): ArchiveFilePort {
  function current() {
    if (options.signal?.aborted)
      throw Object.assign(new Error("Source file selection cancelled."), { name: "AbortError" });
  }
  return {
    get length() {
      current();
      return files.length;
    },
    get(index) {
      current();
      const file = files.item(index);
      if (!file) return null;
      const relative = file.webkitRelativePath || file.name,
        path =
          options.flattenDirectory && file.webkitRelativePath
            ? relative.slice(relative.indexOf("/") + 1)
            : relative;
      return {
        path,
        size: file.size,
        lastModified: file.lastModified,
        async read(start, end) {
          current();
          if (
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start < 0 ||
            end < start ||
            end > file.size ||
            end - start > ARCHIVE_SELECTION_LIMITS.readBytes
          )
            throw new Error("Source read exceeds a bounded file chunk.");
          const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
          current();
          return bytes;
        },
      };
    },
  };
}
