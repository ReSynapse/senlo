import {
  failArchivePreparation,
  disposeArchivePreparation,
} from "./archive-preparation-cleanup.ts";
/** Whole raw-source archive preflight; no mutation/provider port. The returned
 * virtual original files feed the existing selection index and source planner.
 * Descriptors and individual chunk locators live on private disk, never in a
 * file-sized locator array. Original selected files remain borrowed. */
import { z } from "zod";
import { ApiError } from "./api/client.ts";
import type { ArchiveFile } from "./mail-archive.ts";
import type { ArchiveStore, ArchiveStoreFactory } from "./archive-store.ts";
import type { ArchiveFilePort } from "./archive-selection.ts";
import { ARCHIVE_SELECTION_LIMITS } from "./archive-selection.ts";
import { ARCHIVE_CHUNK_BYTES, ArchiveSha256, archiveSha256 } from "./archive-hash.ts";
import { encodeArchiveJson, decodeArchiveJson } from "./archive-json.ts";
import {
  readPortableZipDirectory,
  readPortableZipFile,
  type StoredFile,
} from "./portable-mail-import.ts";
import {
  PORTABLE_V2_LIMITS as limits,
  PORTABLE_V2_ZERO_HASH,
  archiveV2Hash,
} from "./contracts/mail-archive-v2.ts";
import {
  sourceEvidenceRoot,
  sourceEvidenceIndex,
  sourceEvidenceVolume,
  sourceEvidencePayload,
  sourceEvidenceOrdinal,
  sourceEvidenceFile,
  sourceEvidenceInvalid as invalid,
  SOURCE_EVIDENCE_MANIFEST,
  SourceEvidenceState,
} from "./source-evidence-format.ts";

export interface SourceEvidenceFiles {
  filenames(): AsyncIterable<string>;
  get(filename: string): Promise<ArchiveFile | null>;
}
const count = z.number().int().nonnegative().safe();
function checkedJson<T>(schema: z.ZodType<T>, bytes: Uint8Array, maximum: number) {
  try {
    return schema.parse(decodeArchiveJson(bytes, maximum));
  } catch {
    return invalid();
  }
}
const locatorSchema = z
  .object({
    volume: count.positive().max(limits.volumes),
    sequence: count.positive(),
    offset: count.max(limits.volumeBytes),
    size: count.positive().max(ARCHIVE_CHUNK_BYTES),
    crc: count.max(0xffffffff),
    sha256: archiveV2Hash,
  })
  .strict();
const descriptorKey = (ordinal: number) => `file/${sourceEvidenceOrdinal(ordinal)}`;
function chunkKey(ordinal: number, index: number) {
  count.max(Math.ceil(limits.logicalBytes / ARCHIVE_CHUNK_BYTES)).parse(index);
  return `chunk/${sourceEvidenceOrdinal(ordinal)}/${String(index).padStart(16, "0")}`;
}
export async function parseSourceEvidence(
  selected: SourceEvidenceFiles,
  options: {
    store: ArchiveStoreFactory;
    signal?: AbortSignal;
    progress?: (files: number, volumes: number) => void;
  },
) {
  const externalSignal = options.signal,
    controller = new AbortController(),
    signal = controller.signal;
  let provider: SourceEvidenceFiles | null = selected,
    store: ArchiveStore | undefined,
    state: SourceEvidenceState | undefined,
    closed = false,
    locked = false,
    disposing: Promise<void> | undefined,
    cache: { key: string; bytes: Uint8Array } | undefined;
  function current() {
    if (closed || signal.aborted)
      throw Object.assign(new Error("Source evidence review is closed."), { name: "AbortError" });
  }
  async function dispose() {
    if (disposing) return disposing;
    closed = true;
    externalSignal?.removeEventListener("abort", onAbort);
    controller.abort();
    provider = null;
    cache = undefined;
    state?.destroy();
    disposing = store ? store.dispose() : Promise.resolve();
    return disposing;
  }
  function onAbort() {
    void dispose().catch(() => {});
  }
  externalSignal?.addEventListener("abort", onAbort, { once: true });
  if (externalSignal?.aborted) await dispose();
  async function file(name: string, maximum: number) {
    current();
    const result = await provider!.get(name);
    current();
    if (
      !result ||
      result.path !== name ||
      !Number.isSafeInteger(result.size) ||
      result.size < 0 ||
      result.size > maximum
    )
      invalid();
    return result;
  }
  async function read(source: ArchiveFile, start: number, end: number) {
    current();
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      end < start ||
      end > source.size ||
      end - start > ARCHIVE_SELECTION_LIMITS.readBytes
    )
      invalid();
    const bytes = await source.read(start, end);
    current();
    if (!(bytes instanceof Uint8Array) || bytes.length !== end - start) invalid();
    return new Uint8Array(bytes);
  }
  async function capture(source: ArchiveFile) {
    const bytes = new Uint8Array(source.size),
      hash = new ArchiveSha256();
    try {
      for (let start = 0; start < source.size; start += ARCHIVE_CHUNK_BYTES) {
        const part = await read(source, start, Math.min(source.size, start + ARCHIVE_CHUNK_BYTES));
        current();
        bytes.set(part, start);
        hash.update(part);
      }
      return {
        sha256: hash.digest(),
        source: {
          path: source.path,
          size: source.size,
          lastModified: source.lastModified,
          async read(start: number, end: number) {
            current();
            return bytes.subarray(start, end);
          },
        } satisfies ArchiveFile,
      };
    } finally {
      hash.destroy();
    }
  }
  async function payload(entry: StoredFile, expected: { size: number; sha256: string }) {
    current();
    // Own the exact bytes before CRC/SHA checks, including lazy reads from
    // platform ports that reuse or mutate a buffer after resolving a read.
    const original = entry.archive;
    const bytes = await readPortableZipFile(
      {
        ...entry,
        archive: {
          path: original.path,
          size: original.size,
          lastModified: original.lastModified,
          read: (start, end) => read(original, start, end),
        },
      },
      expected,
      async (value) => archiveSha256(value),
      signal,
    );
    current();
    return new Uint8Array(bytes);
  }
  async function insert(key: string, bytes: Uint8Array) {
    current();
    const inserted = await store!.insert(key, bytes);
    current();
    if (!inserted) invalid();
  }
  let root: z.output<typeof sourceEvidenceRoot>;
  try {
    const manifest = await file(SOURCE_EVIDENCE_MANIFEST, limits.rootBytes);
    root = checkedJson(
      sourceEvidenceRoot,
      await read(manifest, 0, manifest.size),
      limits.rootBytes,
    );
    current();
    const acquired = await options.store(signal);
    if (closed || signal.aborted) {
      await disposeArchivePreparation([() => acquired.dispose()]);
      current();
    }
    store = acquired;
    state = new SourceEvidenceState(root.source);
    let selectedCount = 0;
    const prefix = `sources-${root.exportId}-`;
    for await (const name of provider!.filenames()) {
      current();
      let key: string;
      if (name === SOURCE_EVIDENCE_MANIFEST) key = "selected/root";
      else {
        if (typeof name !== "string" || !name.startsWith(prefix) || !name.endsWith(".zip"))
          invalid();
        const digits = name.slice(prefix.length, -4),
          index = Number(digits);
        if (
          !/^[0-9]{8}$/.test(digits) ||
          index < 1 ||
          index > root.volumeCount ||
          sourceEvidenceVolume(root.exportId, index) !== name
        )
          invalid();
        key = `selected/${digits}`;
      }
      await insert(key, new Uint8Array());
      if (++selectedCount > root.volumeCount + 1) invalid();
    }
    if (selectedCount !== root.volumeCount + 1) invalid();
    let previous = PORTABLE_V2_ZERO_HASH,
      ordinal = -1,
      fileChunks = 0,
      completeFiles = 0;
    for (let volume = 1; volume <= root.volumeCount; volume++) {
      const captured = await capture(
        await file(sourceEvidenceVolume(root.exportId, volume), limits.volumeBytes),
      );
      current();
      const entries = await readPortableZipDirectory(captured.source, signal, {
        volumeBytes: limits.volumeBytes,
        directoryBytes: limits.zipDirectoryBytes,
        files: limits.zipFiles,
        entryBytes: ARCHIVE_CHUNK_BYTES,
      });
      current();
      const header = entries.get("volume.json");
      if (!header || header.size > limits.indexBytes) invalid();
      const headerBytes = await read(captured.source, header.offset, header.offset + header.size),
        index = checkedJson(
          sourceEvidenceIndex,
          await payload(header, { size: header.size, sha256: archiveSha256(headerBytes) }),
          limits.indexBytes,
        );
      if (
        index.exportId !== root.exportId ||
        index.index !== volume ||
        index.previousSha256 !== previous
      )
        invalid();
      let used = 1;
      for (const record of index.records) {
        current();
        const name = sourceEvidencePayload(record),
          entry = name ? entries.get(name) : undefined;
        if (name && !entry) invalid();
        const bytes = record.kind === "file_end" ? undefined : await payload(entry!, record);
        current();
        state.accept(record, bytes);
        if (record.kind === "file_start") {
          ordinal = record.ordinal;
          fileChunks = 0;
          await insert(descriptorKey(ordinal), bytes!);
        } else if (record.kind === "chunk") {
          await insert(
            chunkKey(ordinal, fileChunks++),
            encodeArchiveJson(
              {
                volume,
                sequence: record.sequence,
                offset: entry!.offset,
                size: entry!.size,
                crc: entry!.crc,
                sha256: record.sha256,
              },
              limits.indexRecordBytes,
            ),
          );
        } else completeFiles++;
        if (entry) used++;
      }
      if (used !== entries.size) invalid();
      previous = captured.sha256;
      options.progress?.(completeFiles, volume);
      current();
    }
    const summary = state.finish();
    if (previous !== root.lastVolumeSha256 || summary.chunkCount !== root.chunkCount) invalid();
    state.destroy();
    state = undefined;
    current();
  } catch (error) {
    return failArchivePreparation(error, [dispose]);
  }

  async function run<T>(operation: () => Promise<T>) {
    current();
    if (locked) throw new ApiError(409, "source_evidence_busy", "Read one source file at a time.");
    locked = true;
    try {
      const result = await operation();
      current();
      return result;
    } catch (error) {
      await dispose();
      throw error;
    } finally {
      locked = false;
    }
  }
  async function get(index: number): Promise<ArchiveFile | null> {
    return run(async () => {
      if (!Number.isSafeInteger(index) || index < 0) invalid();
      if (index >= root.source.root.sourceFileCount) return null;
      const encoded = await store!.get(descriptorKey(index));
      current();
      if (!encoded) invalid();
      const declaration = sourceEvidenceFile(encoded);
      if (declaration.ordinal !== index) invalid();
      return {
        path: declaration.path,
        size: declaration.size,
        lastModified: declaration.lastModified,
        read: (start, end) =>
          run(async () => {
            if (
              !Number.isSafeInteger(start) ||
              !Number.isSafeInteger(end) ||
              start < 0 ||
              end < start ||
              end > declaration.size ||
              end - start > ARCHIVE_SELECTION_LIMITS.readBytes
            )
              invalid();
            const output = new Uint8Array(end - start);
            for (let position = start; position < end;) {
              const part = Math.floor(position / ARCHIVE_CHUNK_BYTES),
                key = chunkKey(index, part);
              if (cache?.key !== key) {
                const encoded = await store!.get(key);
                current();
                if (!encoded) invalid();
                const locator = checkedJson(locatorSchema, encoded, limits.indexRecordBytes);
                if (
                  locator.volume > root.volumeCount ||
                  locator.sequence > root.chunkCount ||
                  locator.offset + locator.size > limits.volumeBytes ||
                  locator.size !==
                    Math.min(ARCHIVE_CHUNK_BYTES, declaration.size - part * ARCHIVE_CHUNK_BYTES)
                )
                  invalid();
                const archive = await file(
                    sourceEvidenceVolume(root.exportId, locator.volume),
                    limits.volumeBytes,
                  ),
                  bytes = await payload(
                    {
                      ...locator,
                      path: `chunks/${String(locator.sequence).padStart(16, "0")}.bin`,
                      archive,
                    },
                    locator,
                  );
                current();
                cache = { key, bytes };
              }
              const offset = position % ARCHIVE_CHUNK_BYTES,
                size = Math.min(end - position, cache.bytes.length - offset);
              if (size <= 0) invalid();
              output.set(cache.bytes.subarray(offset, offset + size), position - start);
              position += size;
            }
            return output;
          }),
      };
    });
  }
  const files: ArchiveFilePort = {
    get length() {
      current();
      return root.source.root.sourceFileCount;
    },
    get,
  };
  return {
    get root() {
      current();
      return sourceEvidenceRoot.parse(root);
    },
    files,
    dispose,
  };
}
