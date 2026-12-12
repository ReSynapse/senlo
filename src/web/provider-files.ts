import type { ArchiveFile } from "../core/mail-archive.ts";
import type { Inflate } from "../core/mail-containers.ts";

/** Browser decompression for Takeout .zip/.tgz members. Bytes stay in memory
 * only while a message is being reviewed or uploaded. */
export const browserInflate: Inflate = (format, input) => ({
  async *[Symbol.asyncIterator]() {
    const iterator = input[Symbol.asyncIterator]();
    const source = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await iterator.next();
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
      async cancel() {
        await iterator.return?.();
      },
    });
    const reader = source
      .pipeThrough(
        new DecompressionStream(format) as unknown as TransformStream<Uint8Array, Uint8Array>,
      )
      .getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  },
});

export function archiveFile(file: File, path = file.webkitRelativePath || file.name): ArchiveFile {
  return {
    path,
    size: file.size,
    lastModified: file.lastModified,
    read: async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
  };
}

function entryFile(entry: FileSystemFileEntry) {
  return new Promise<File>((resolve, reject) => entry.file(resolve, reject));
}
async function directoryEntries(entry: FileSystemDirectoryEntry) {
  const reader = entry.createReader(),
    all: FileSystemEntry[] = [];
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (!batch.length) return all;
    all.push(...batch);
  }
}
/** Dropped files and folders (Apple .mbox bundles, Thunderbird folders), with
 * their relative paths so folder names still map to mailboxes. */
export async function droppedFiles(transfer: DataTransfer): Promise<ArchiveFile[]> {
  const roots = Array.from(transfer.items, (item) => item.webkitGetAsEntry?.() ?? null);
  if (roots.some((root) => !root)) return Array.from(transfer.files, (file) => archiveFile(file));
  const files: ArchiveFile[] = [];
  async function walk(entry: FileSystemEntry) {
    if (entry.isFile) {
      const file = await entryFile(entry as FileSystemFileEntry);
      files.push(archiveFile(file, entry.fullPath.replace(/^\/+/, "")));
    } else if (entry.isDirectory)
      for (const child of await directoryEntries(entry as FileSystemDirectoryEntry))
        await walk(child);
  }
  for (const root of roots) await walk(root!);
  return files;
}
