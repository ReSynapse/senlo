import { failArchivePreparation } from "./archive-preparation-cleanup.ts";
/** File handles stay with the platform. The private index stores only a numeric
 * locator and reviewed path/size/mtime; enumeration never creates a file map. */
import { ApiError } from "./api/client.ts";
import { archiveSha256 } from "./archive-hash.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata, utf16Bytes } from "./archive-metadata.ts";
import type { ArchiveFile } from "./mail-archive.ts";
import type { ArchiveStoreFactory } from "./archive-store.ts";
import { z } from "zod";
export const ARCHIVE_SELECTION_LIMITS = Object.freeze({
  files: 4_000_000,
  pathCodeUnits: 65_536,
  recordBytes: 256 * 1024,
  readBytes: 1024 * 1024,
});
export interface ArchiveFilePort {
  readonly length: number;
  get(index: number): Promise<ArchiveFile | null> | ArchiveFile | null;
}
const recordSchema = z
  .object({
    index: z.number().int().nonnegative().safe(),
    path: z.string().min(1).max(ARCHIVE_SELECTION_LIMITS.pathCodeUnits),
    size: z.number().int().nonnegative().safe(),
    lastModified: z.number().int().safe(),
  })
  .strict();
type Record = z.output<typeof recordSchema>;
const foldSchema = z.object({ path: z.string(), ambiguous: z.boolean() }).strict();
function invalid(
  message = "Selected archive paths or file metadata are invalid. Select one complete archive.",
): never {
  throw new ApiError(422, "invalid_archive_selection", message);
}
function changed(): never {
  throw new ApiError(
    409,
    "archive_source_changed",
    "A selected source file changed or became unavailable. Select and review the complete archive again.",
  );
}
export function archiveSourcePath(value: string) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > ARCHIVE_SELECTION_LIMITS.pathCodeUnits
  )
    invalid();
  const path = value.replaceAll("\\", "/");
  if (
    path.startsWith("/") ||
    /^[a-z]:/i.test(path) ||
    path.includes("\u0000") ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  )
    invalid();
  return path;
}
export const archivePathKey = (path: string) => archiveSha256(utf16Bytes(path));
function record(bytes: Uint8Array) {
  return recordSchema.parse(decodeArchiveMetadata(bytes, ARCHIVE_SELECTION_LIMITS.recordBytes));
}
export async function indexArchiveSelection(
  port: ArchiveFilePort,
  options: {
    store: ArchiveStoreFactory;
    signal?: AbortSignal;
    progress?: (count: number) => void;
  },
) {
  const count = port.length;
  if (!Number.isSafeInteger(count) || count < 1 || count > ARCHIVE_SELECTION_LIMITS.files)
    invalid("Select a nonempty archive within the supported file-count bound.");
  let provider: ArchiveFilePort | null = port,
    disposed = false,
    disposing: Promise<void> | undefined;
  function current() {
    if (disposed || options.signal?.aborted)
      throw Object.assign(new Error("Archive file selection is closed."), { name: "AbortError" });
    if (provider && provider.length !== count) changed();
  }
  current();
  const store = await options.store(options.signal);
  async function dispose() {
    if (disposing) return disposing;
    disposed = true;
    provider = null;
    disposing = store.dispose();
    return disposing;
  }
  async function at(saved: Record) {
    current();
    const file = await provider!.get(saved.index);
    current();
    if (
      !file ||
      archiveSourcePath(file.path) !== saved.path ||
      file.size !== saved.size ||
      file.lastModified !== saved.lastModified
    )
      changed();
    return file;
  }
  async function get(path: string): Promise<ArchiveFile | null> {
    current();
    path = archiveSourcePath(path);
    const bytes = await store.get("path/" + archivePathKey(path));
    current();
    if (!bytes) return null;
    const saved = record(bytes);
    if (saved.path !== path) invalid();
    await at(saved);
    return {
      path: saved.path,
      size: saved.size,
      lastModified: saved.lastModified,
      async read(start, end) {
        current();
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          end < start ||
          end > saved.size ||
          end - start > ARCHIVE_SELECTION_LIMITS.readBytes
        )
          invalid("Source reads must fit one bounded archive chunk.");
        const file = await at(saved),
          bytes = await file.read(start, end);
        current();
        if (!(bytes instanceof Uint8Array) || bytes.length !== end - start) changed();
        const owned = new Uint8Array(bytes);
        await at(saved);
        return owned;
      },
    };
  }
  try {
    current();
    for (let index = 0; index < count; index++) {
      current();
      const file = await provider!.get(index);
      current();
      if (!file || provider!.length !== count) changed();
      const saved = recordSchema.safeParse({
        index,
        path: archiveSourcePath(file.path),
        size: file.size,
        lastModified: file.lastModified,
      });
      if (!saved.success) invalid();
      const key = archivePathKey(saved.data.path),
        bytes = encodeArchiveMetadata(saved.data, ARCHIVE_SELECTION_LIMITS.recordBytes);
      if (!(await store.insert("path/" + key, bytes)))
        invalid("Two selected files have the same archive path. Select one complete archive.");
      const folded = "fold/" + archivePathKey(saved.data.path.toLowerCase()),
        fold = encodeArchiveMetadata(
          { path: saved.data.path, ambiguous: false },
          ARCHIVE_SELECTION_LIMITS.recordBytes,
        );
      if (!(await store.insert(folded, fold))) {
        const existing = await store.get(folded);
        current();
        if (!existing) invalid();
        const value = foldSchema.parse(
          decodeArchiveMetadata(existing, ARCHIVE_SELECTION_LIMITS.recordBytes),
        );
        if (!value.ambiguous) {
          await store.delete(folded);
          if (
            !(await store.insert(
              folded,
              encodeArchiveMetadata(
                { path: value.path, ambiguous: true },
                ARCHIVE_SELECTION_LIMITS.recordBytes,
              ),
            ))
          )
            invalid();
        }
      }
      options.progress?.(index + 1);
    }
    current();
    return {
      count,
      assertOpen: current,
      async page(after?: string, limit = 50) {
        current();
        const page = await store.page({ prefix: "path/", after, limit });
        current();
        return { files: page.records.map((row) => record(row.bytes)), nextCursor: page.nextCursor };
      },
      async *filenames() {
        let after: string | undefined;
        do {
          current();
          const page = await store.page({ prefix: "path/", after, limit: 50 });
          current();
          for (const row of page.records) yield record(row.bytes).path;
          after = page.nextCursor ?? undefined;
        } while (after);
      },
      get,
      async getFolded(path: string) {
        current();
        const bytes = await store.get(
          "fold/" + archivePathKey(archiveSourcePath(path).toLowerCase()),
        );
        current();
        if (!bytes) return null;
        const value = foldSchema.parse(
          decodeArchiveMetadata(bytes, ARCHIVE_SELECTION_LIMITS.recordBytes),
        );
        if (value.ambiguous)
          invalid(
            "Source companion filenames differ only by case. Resolve that ambiguity before importing.",
          );
        return get(value.path);
      },
      dispose,
    };
  } catch (error) {
    return failArchivePreparation(error, [dispose]);
  }
}
export type IndexedArchiveSelection = Awaited<ReturnType<typeof indexArchiveSelection>>;
