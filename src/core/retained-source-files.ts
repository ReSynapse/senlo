/** Read-only, single-pass input for exporting original retained source files.
 * This checks the file inventory, not message publication or normalization.
 * The consumer must hash every file before publishing a complete archive.
 * One file and one bounded chunk are live; advancing fences older file handles. */
import type { z } from "zod";
import { ApiError, type ApiClient } from "./api/client.ts";
import { ARCHIVE_CHUNK_BYTES, archiveSha256 } from "./archive-hash.ts";
import { encodeArchiveMetadata } from "./archive-metadata.ts";
import { ARCHIVE_SELECTION_LIMITS, archivePathKey } from "./archive-selection.ts";
import { ArchiveV2InventoryHash } from "./portable-v2-state.ts";
import * as c from "./contracts/mail-source-import.ts";

type Job = z.output<typeof c.sourceImportJob>;
type File = z.output<typeof c.sourceFileReceipt>;
export interface RetainedSourceFile {
  readonly declaration: c.SourceFileInput;
  read(start: number, end: number): Promise<Uint8Array>;
}
const changed = () =>
  new ApiError(
    409,
    "source_export_changed",
    "Retained source files or their proof changed. Refresh the journal before starting a new export.",
  );
const busy = () =>
  new ApiError(409, "source_export_busy", "Consume one source file and one read at a time.");
function input(job: Job): c.SourceImportInput {
  return c.sourceImportInput.parse({
    id: job.id,
    mailboxId: job.mailboxId,
    name: job.name,
    format: job.format,
    root: job.root,
  });
}
function identity(job: Job) {
  return archiveSha256(
    encodeArchiveMetadata({ source: input(job), createdAt: job.createdAt }, 16384),
  );
}
function declaration(file: File): c.SourceFileInput {
  return {
    ordinal: file.ordinal,
    path: file.path,
    size: file.size,
    sha256: file.sha256,
    lastModified: file.lastModified,
  };
}
export async function openRetainedSourceFiles(
  api: ApiClient,
  options: { jobId: string; signal?: AbortSignal },
) {
  const { id } = c.readSourceImport.params.parse({ id: options.jobId });
  const externalSignal = options.signal;
  const controller = new AbortController();
  let client: ApiClient | null = api,
    snapshot: Job | undefined,
    closed = false,
    started = false,
    inventoryComplete = false,
    reading = false,
    io = false,
    token = 0,
    cache: { id: string; index: number; bytes: Uint8Array } | undefined;
  const onAbort = () => close();
  function close() {
    if (closed) return;
    closed = true;
    token++;
    controller.abort();
    externalSignal?.removeEventListener("abort", onAbort);
    client = null;
    snapshot = undefined;
    cache = undefined;
  }
  async function dispose() {
    close();
  }
  function active() {
    if (closed || controller.signal.aborted)
      throw Object.assign(new Error("Retained source export is closed."), { name: "AbortError" });
  }
  function currentFile(expected: number) {
    active();
    if (token !== expected)
      throw new ApiError(409, "source_file_closed", "This source file is no longer active.");
  }
  async function request<T>(read: (client: ApiClient, signal: AbortSignal) => Promise<T>) {
    active();
    if (io) throw busy();
    io = true;
    try {
      const result = await read(client!, controller.signal);
      active();
      return result;
    } finally {
      io = false;
    }
  }
  externalSignal?.addEventListener("abort", onAbort, { once: true });
  if (externalSignal?.aborted) close();
  try {
    const opened = c.sourceImportJob.parse(
      (await request((port, signal) => port.call(c.readSourceImport, { params: { id }, signal })))
        .job,
    );
    active();
    snapshot = opened;
    if (snapshot.id !== id || snapshot.state !== "source_verified") throw changed();
  } catch (error) {
    close();
    throw error;
  }
  const expected = identity(snapshot),
    root = snapshot.root;
  async function verifySnapshot() {
    const current = c.sourceImportJob.parse(
      (await request((port, signal) => port.call(c.readSourceImport, { params: { id }, signal })))
        .job,
    );
    active();
    if (current.state !== "source_verified" || identity(current) !== expected) throw changed();
  }
  async function readFile(file: File, selected: number, start: number, end: number) {
    currentFile(selected);
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > file.size ||
      end - start > ARCHIVE_SELECTION_LIMITS.readBytes
    )
      throw new ApiError(422, "invalid_source_read", "Source read bounds are invalid.");
    if (reading) throw busy();
    reading = true;
    try {
      const output = new Uint8Array(end - start);
      for (let position = start; position < end;) {
        currentFile(selected);
        const index = Math.floor(position / ARCHIVE_CHUNK_BYTES);
        if (cache?.id !== file.id || cache.index !== index) {
          const bytes = await request((port, signal) =>
            port.call(c.downloadSourceChunk, {
              params: {
                id,
                fileId: file.id,
                part: Math.floor(index / c.SOURCE_IMPORT_LIMITS.chunksPerPart),
                chunk: index % c.SOURCE_IMPORT_LIMITS.chunksPerPart,
              },
              signal,
            }),
          );
          currentFile(selected);
          if (
            !(bytes instanceof Uint8Array) ||
            bytes.length !== Math.min(ARCHIVE_CHUNK_BYTES, file.size - index * ARCHIVE_CHUNK_BYTES)
          )
            throw changed();
          cache = { id: file.id, index, bytes: new Uint8Array(bytes) };
        }
        const offset = position % ARCHIVE_CHUNK_BYTES,
          size = Math.min(end - position, cache.bytes.length - offset);
        if (size <= 0) throw changed();
        output.set(cache.bytes.subarray(offset, offset + size), position - start);
        position += size;
      }
      currentFile(selected);
      return output;
    } catch (error) {
      close();
      throw error;
    } finally {
      reading = false;
    }
  }
  async function* files(): AsyncGenerator<RetainedSourceFile> {
    active();
    if (started) throw busy();
    started = true;
    const inventory = new ArchiveV2InventoryHash();
    let ordinal = 0,
      bytes = 0,
      after: number | undefined,
      previous: string | undefined,
      labels = root.labels === null,
      finished = false;
    try {
      do {
        active();
        if (reading) throw busy();
        const page = await request((port, signal) =>
          port.call(c.listSourceFiles, { params: { id }, query: { after }, signal }),
        );
        active();
        if (!page.files.length && page.nextOrdinal !== null) throw changed();
        for (const preview of page.files) {
          active();
          if (reading) throw busy();
          if (
            preview.ordinal !== ordinal ||
            ordinal >= root.sourceFileCount ||
            preview.state !== "verified" ||
            preview.verifiedChunks !== preview.chunks
          )
            throw changed();
          const { filename, pathShortened, ...fields } = preview;
          const file = c.sourceFileReceipt.parse(
            pathShortened
              ? (
                  await request((port, signal) =>
                    port.call(c.describeSourceFile, { params: { id, fileId: preview.id }, signal }),
                  )
                ).file
              : { ...fields, path: filename },
          );
          active();
          if (
            file.id !== preview.id ||
            file.ordinal !== preview.ordinal ||
            file.size !== preview.size ||
            file.sha256 !== preview.sha256 ||
            file.lastModified !== preview.lastModified ||
            file.chunks !== preview.chunks ||
            file.path.slice(0, 500) !== filename ||
            file.path.length > 500 !== pathShortened ||
            file.state !== "verified" ||
            file.verifiedChunks !== file.chunks
          )
            throw changed();
          const key = archivePathKey(file.path);
          if (previous !== undefined && key <= previous) throw changed();
          previous = key;
          inventory.add(
            key,
            archiveSha256(
              encodeArchiveMetadata(
                {
                  path: file.path,
                  size: file.size,
                  sha256: file.sha256,
                  chunks: file.chunks,
                  lastModified: file.lastModified,
                },
                ARCHIVE_SELECTION_LIMITS.recordBytes,
              ),
            ),
          );
          bytes += file.size;
          if (!Number.isSafeInteger(bytes) || bytes > root.sourceBytes) throw changed();
          if (root.labels?.pathSha256 === key) {
            if (file.size !== root.labels.size || file.sha256 !== root.labels.sha256)
              throw changed();
            labels = true;
          }
          const selected = ++token;
          yield {
            declaration: declaration(file),
            read: (start, end) => readFile(file, selected, start, end),
          };
          token++;
          cache = undefined;
          if (reading) throw busy();
          ordinal++;
        }
        if (
          page.nextOrdinal !== null &&
          (page.nextOrdinal !== ordinal - 1 || ordinal >= root.sourceFileCount)
        )
          throw changed();
        after = page.nextOrdinal ?? undefined;
      } while (after !== undefined);
      if (
        ordinal !== root.sourceFileCount ||
        bytes !== root.sourceBytes ||
        inventory.digest() !== root.sourceFilesSha256 ||
        !labels
      )
        throw changed();
      await verifySnapshot();
      active();
      inventoryComplete = true;
      finished = true;
    } finally {
      inventory.destroy();
      token++;
      cache = undefined;
      if (!finished) close();
    }
  }
  return {
    get source() {
      active();
      return input(snapshot!);
    },
    files,
    async verifyInventory() {
      active();
      if (!inventoryComplete || reading) throw changed();
      try {
        await verifySnapshot();
        active();
      } catch (error) {
        close();
        throw error;
      }
    },
    dispose,
  };
}
