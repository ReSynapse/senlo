/** Bounded raw-source ZIP volumes. Partial volumes have no complete manifest.
 * Owns the input immediately, including failed construction; callers must not
 * share/reuse it. Saving/acknowledgement belongs to the platform coordinator. */
import type { SourceImportInput } from "./contracts/mail-source-import.ts";
import { sourceImportInput, sourceFileInput } from "./contracts/mail-source-import.ts";
import {
  PORTABLE_V2_LIMITS as limits,
  PORTABLE_V2_METADATA_ENCODING,
  PORTABLE_V2_ZERO_HASH,
} from "./contracts/mail-archive-v2.ts";
import type { RetainedSourceFile } from "./retained-source-files.ts";
import { archiveSha256 } from "./archive-hash.ts";
import { ARCHIVE_SELECTION_LIMITS } from "./archive-selection.ts";
import { encodeArchiveMetadata } from "./archive-metadata.ts";
import { encodeArchiveJson } from "./archive-json.ts";
import { storedZip, type ZipFile } from "./portable-mail-export.ts";
import {
  SOURCE_EVIDENCE_FORMAT,
  sourceEvidenceRoot,
  sourceEvidenceVolume,
  sourceEvidencePayload,
  sourceEvidenceInvalid as invalid,
  SourceEvidenceState,
  type SourceEvidenceRecord,
  type SourceEvidenceRoot,
} from "./source-evidence-format.ts";

export interface SourceEvidenceInput {
  readonly source: SourceImportInput;
  files(): AsyncIterable<RetainedSourceFile>;
  verifyInventory(): Promise<void>;
  dispose(): Promise<void>;
}
interface Emission {
  record: SourceEvidenceRecord;
  bytes?: Uint8Array;
}
const text = new TextEncoder();
export async function createSourceEvidenceWriter(options: {
  input: SourceEvidenceInput;
  exportId: string;
  createdAt: string;
  volumeBytes?: number;
  signal?: AbortSignal;
}) {
  let input: SourceEvidenceInput | null = options.input;
  let closed = false,
    locked = false,
    finished = false,
    volumeCount = 0,
    previous = PORTABLE_V2_ZERO_HASH,
    pending: Emission | undefined,
    root: SourceEvidenceRoot | undefined,
    disposing: Promise<void> | undefined;
  const signal = options.signal;
  function active() {
    if (closed || signal?.aborted)
      throw Object.assign(new Error("Source export is closed."), { name: "AbortError" });
  }
  let source: SourceImportInput, exportId: string, createdAt: string, preferred: number;
  try {
    active();
    source = sourceImportInput.parse(input.source);
    exportId = sourceEvidenceRoot.shape.exportId.parse(options.exportId);
    createdAt = sourceEvidenceRoot.shape.createdAt.parse(options.createdAt);
    preferred = options.volumeBytes ?? limits.volumeBytes;
    if (!Number.isSafeInteger(preferred) || preferred < 1 || preferred > limits.volumeBytes)
      invalid();
  } catch (error) {
    await input.dispose();
    input = null;
    throw error;
  }
  const identity = archiveSha256(encodeArchiveMetadata(source, limits.rootBytes)),
    state = new SourceEvidenceState(source);
  async function* records(): AsyncGenerator<Emission> {
    let sequence = 0;
    for await (const original of input!.files()) {
      active();
      const file = sourceFileInput.parse(original.declaration),
        bytes = encodeArchiveMetadata(file, ARCHIVE_SELECTION_LIMITS.recordBytes);
      yield {
        record: {
          kind: "file_start",
          ordinal: file.ordinal,
          size: bytes.length,
          sha256: archiveSha256(bytes),
        },
        bytes,
      };
      for (let start = 0; start < file.size; start += limits.chunkBytes) {
        active();
        const end = Math.min(file.size, start + limits.chunkBytes),
          result = await original.read(start, end);
        active();
        if (!(result instanceof Uint8Array) || result.length !== end - start) invalid();
        const bytes = new Uint8Array(result);
        yield {
          record: {
            kind: "chunk",
            sequence: ++sequence,
            size: bytes.length,
            sha256: archiveSha256(bytes),
          },
          bytes,
        };
      }
      yield { record: { kind: "file_end" } };
    }
  }
  const iterator = records();
  function onAbort() {
    void dispose().catch(() => {});
  }
  async function dispose() {
    if (disposing) return disposing;
    closed = true;
    signal?.removeEventListener("abort", onAbort);
    pending = undefined;
    root = undefined;
    state.destroy();
    const owned = input;
    input = null;
    disposing = (async () => {
      const results = await Promise.allSettled([owned?.dispose(), iterator.return(undefined)]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    })();
    return disposing;
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) {
    await dispose();
    active();
  }
  return {
    async nextVolume() {
      active();
      if (locked) throw new Error("Wait for the current source export operation.");
      if (finished) return null;
      locked = true;
      try {
        const records: SourceEvidenceRecord[] = [],
          files: ZipFile[] = [];
        let recordBytes = 0,
          content = 0,
          packaging = 0,
          directory = 46 + text.encode("volume.json").length;
        const index = volumeCount + 1;
        if (index > limits.volumes) invalid();
        const header = {
          format: SOURCE_EVIDENCE_FORMAT,
          exportId,
          index,
          previousSha256: previous,
          records: [],
        };
        const headerBytes = encodeArchiveJson(header, limits.indexBytes).length;
        for (;;) {
          active();
          if (!pending) {
            const next = await iterator.next();
            active();
            if (next.done) {
              finished = true;
              break;
            }
            pending = next.value;
          }
          const { record, bytes } = pending,
            path = sourceEvidencePayload(record),
            encoded = encodeArchiveJson(record, limits.indexRecordBytes),
            nextIndex = headerBytes + recordBytes + encoded.length + records.length,
            nameBytes = path ? text.encode(path).length : 0,
            nextContent = content + (bytes?.length ?? 0),
            nextPackaging = packaging + (path ? 76 + 2 * nameBytes : 0),
            nextDirectory = directory + (path ? 46 + nameBytes : 0),
            size =
              nextContent +
              nextPackaging +
              nextIndex +
              76 +
              2 * text.encode("volume.json").length +
              22;
          if (
            records.length === limits.volumeRecords ||
            nextIndex > limits.indexBytes ||
            (path && files.length + 2 > limits.zipFiles) ||
            nextDirectory > limits.zipDirectoryBytes ||
            size > limits.volumeBytes ||
            (records.length > 0 && size > preferred)
          ) {
            if (!records.length) invalid();
            break;
          }
          state.accept(record, bytes);
          records.push(record);
          if (path) files.push({ path, bytes: bytes! });
          recordBytes += encoded.length;
          content = nextContent;
          packaging = nextPackaging;
          directory = nextDirectory;
          pending = undefined;
        }
        if (!records.length) return null;
        files.push({
          path: "volume.json",
          bytes: encodeArchiveJson({ ...header, records }, limits.indexBytes),
        });
        const bytes = storedZip(files);
        if (bytes.length > limits.volumeBytes) invalid();
        volumeCount = index;
        previous = archiveSha256(bytes);
        active();
        return {
          filename: sourceEvidenceVolume(exportId, index),
          index,
          bytes,
          finalVolume: finished,
        };
      } catch (error) {
        await dispose();
        throw error;
      } finally {
        locked = false;
      }
    },
    async finalManifest() {
      active();
      if (root)
        return {
          root: sourceEvidenceRoot.parse(root),
          bytes: encodeArchiveJson(root, limits.rootBytes),
        };
      if (locked || !finished || pending)
        throw new Error("Finish and save every source volume before requesting its manifest.");
      locked = true;
      try {
        const summary = state.finish();
        await input!.verifyInventory();
        active();
        if (
          archiveSha256(
            encodeArchiveMetadata(sourceImportInput.parse(input!.source), limits.rootBytes),
          ) !== identity
        )
          invalid();
        const checked = sourceEvidenceRoot.parse({
            format: SOURCE_EVIDENCE_FORMAT,
            exportId,
            createdAt,
            source,
            metadataEncoding: PORTABLE_V2_METADATA_ENCODING,
            complete: true,
            volumeCount,
            lastVolumeSha256: previous,
            ...summary,
          }),
          bytes = encodeArchiveJson(checked, limits.rootBytes);
        await input!.dispose();
        active();
        input = null;
        root = checked;
        state.destroy();
        return { root: sourceEvidenceRoot.parse(checked), bytes };
      } catch (error) {
        await dispose();
        throw error;
      } finally {
        locked = false;
      }
    },
    dispose,
  };
}
