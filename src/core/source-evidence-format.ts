/** Raw source evidence is separate from normalized mailbox copies. Its source
 * summary is provenance; only original file declarations/bytes are proved here. */
import { z } from "zod";
import { ApiError } from "./api/client.ts";
import { ARCHIVE_CHUNK_BYTES, ArchiveSha256, archiveSha256 } from "./archive-hash.ts";
import { archivePathKey, ARCHIVE_SELECTION_LIMITS } from "./archive-selection.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata } from "./archive-metadata.ts";
import { ArchiveV2InventoryHash } from "./portable-v2-state.ts";
import {
  sourceImportInput,
  sourceFileInput,
  type SourceImportRoot,
} from "./contracts/mail-source-import.ts";
import {
  archiveV2Hash,
  PORTABLE_V2_LIMITS,
  PORTABLE_V2_METADATA_ENCODING,
} from "./contracts/mail-archive-v2.ts";

export const SOURCE_EVIDENCE_FORMAT = "senlo-source-evidence-v1";
export const SOURCE_EVIDENCE_MANIFEST = "source-evidence.json";
const count = z.number().int().nonnegative().safe();
const payload = {
  size: count.positive().max(ARCHIVE_CHUNK_BYTES),
  sha256: archiveV2Hash,
};
export const sourceEvidenceRecord = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("file_start"),
      ordinal: sourceFileInput.shape.ordinal,
      size: count.positive().max(ARCHIVE_SELECTION_LIMITS.recordBytes),
      sha256: archiveV2Hash,
    })
    .strict(),
  z.object({ kind: z.literal("chunk"), sequence: count.positive(), ...payload }).strict(),
  z.object({ kind: z.literal("file_end") }).strict(),
]);
export const sourceEvidenceIndex = z
  .object({
    format: z.literal(SOURCE_EVIDENCE_FORMAT),
    exportId: z.uuid(),
    index: count.positive().max(PORTABLE_V2_LIMITS.volumes),
    previousSha256: archiveV2Hash,
    records: z.array(sourceEvidenceRecord).min(1).max(PORTABLE_V2_LIMITS.volumeRecords),
  })
  .strict();
export const sourceEvidenceRoot = z
  .object({
    format: z.literal(SOURCE_EVIDENCE_FORMAT),
    exportId: z.uuid(),
    createdAt: z.iso.datetime(),
    source: sourceImportInput,
    metadataEncoding: z.literal(PORTABLE_V2_METADATA_ENCODING),
    complete: z.literal(true),
    volumeCount: count.positive().max(PORTABLE_V2_LIMITS.volumes),
    lastVolumeSha256: archiveV2Hash,
    chunkCount: count,
  })
  .strict();
export type SourceEvidenceRecord = z.output<typeof sourceEvidenceRecord>;
export type SourceEvidenceRoot = z.output<typeof sourceEvidenceRoot>;
export function sourceEvidenceInvalid(): never {
  throw new ApiError(
    422,
    "invalid_source_evidence",
    "Source evidence is incomplete, changed, corrupt or inconsistent.",
  );
}
export function sourceEvidenceOrdinal(ordinal: number) {
  return String(sourceFileInput.shape.ordinal.parse(ordinal)).padStart(16, "0");
}
export function sourceEvidenceVolume(exportId: string, index: number) {
  return `sources-${sourceEvidenceRoot.shape.exportId.parse(exportId)}-${String(sourceEvidenceRoot.shape.volumeCount.parse(index)).padStart(8, "0")}.zip`;
}
export function sourceEvidencePayload(record: SourceEvidenceRecord) {
  if (record.kind === "file_start")
    return `descriptors/${sourceEvidenceOrdinal(record.ordinal)}.bin`;
  if (record.kind === "chunk") return `chunks/${String(record.sequence).padStart(16, "0")}.bin`;
  return null;
}
export function sourceEvidenceFile(bytes: Uint8Array) {
  try {
    return sourceFileInput.parse(
      decodeArchiveMetadata(bytes, ARCHIVE_SELECTION_LIMITS.recordBytes),
    );
  } catch {
    return sourceEvidenceInvalid();
  }
}

/** Constant-space whole-file and ordered global inventory verification. */
export class SourceEvidenceState {
  private readonly inventory = new ArchiveV2InventoryHash();
  private readonly root: SourceImportRoot;
  private current:
    | { file: z.output<typeof sourceFileInput>; hash: ArchiveSha256; bytes: number }
    | undefined;
  private previous: string | undefined;
  private files = 0;
  private bytes = 0;
  private chunks = 0;
  private labels: boolean;
  private closed = false;
  constructor(source: z.input<typeof sourceImportInput>) {
    this.root = sourceImportInput.parse(source).root;
    this.labels = this.root.labels === null;
  }
  accept(value: SourceEvidenceRecord, bytes?: Uint8Array) {
    try {
      if (this.closed) sourceEvidenceInvalid();
      const parsed = sourceEvidenceRecord.safeParse(value);
      if (!parsed.success) sourceEvidenceInvalid();
      const record = parsed.data;
      if (record.kind === "file_start") {
        if (
          this.current ||
          this.files >= this.root.sourceFileCount ||
          record.ordinal !== this.files ||
          !bytes ||
          bytes.length !== record.size ||
          archiveSha256(bytes) !== record.sha256
        )
          sourceEvidenceInvalid();
        const file = sourceEvidenceFile(bytes),
          key = archivePathKey(file.path);
        if (
          file.ordinal !== record.ordinal ||
          (this.previous !== undefined && key <= this.previous)
        )
          sourceEvidenceInvalid();
        this.previous = key;
        this.inventory.add(
          key,
          archiveSha256(
            encodeArchiveMetadata(
              {
                path: file.path,
                size: file.size,
                sha256: file.sha256,
                chunks: Math.ceil(file.size / ARCHIVE_CHUNK_BYTES),
                lastModified: file.lastModified,
              },
              ARCHIVE_SELECTION_LIMITS.recordBytes,
            ),
          ),
        );
        if (this.root.labels?.pathSha256 === key) {
          if (file.size !== this.root.labels.size || file.sha256 !== this.root.labels.sha256)
            sourceEvidenceInvalid();
          this.labels = true;
        }
        this.current = { file, hash: new ArchiveSha256(), bytes: 0 };
      } else if (record.kind === "chunk") {
        const current = this.current;
        if (
          !current ||
          record.sequence !== this.chunks + 1 ||
          record.size !== Math.min(ARCHIVE_CHUNK_BYTES, current.file.size - current.bytes) ||
          !bytes ||
          bytes.length !== record.size ||
          archiveSha256(bytes) !== record.sha256
        )
          sourceEvidenceInvalid();
        current.hash.update(bytes);
        current.bytes += bytes.length;
        this.bytes += bytes.length;
        this.chunks++;
        if (!Number.isSafeInteger(this.bytes) || this.bytes > this.root.sourceBytes)
          sourceEvidenceInvalid();
      } else {
        const current = this.current;
        if (
          bytes !== undefined ||
          !current ||
          current.bytes !== current.file.size ||
          current.hash.digest() !== current.file.sha256
        )
          sourceEvidenceInvalid();
        current.hash.destroy();
        this.current = undefined;
        this.files++;
      }
    } catch (error) {
      this.destroy();
      throw error;
    }
  }
  finish() {
    try {
      if (
        this.closed ||
        this.current ||
        this.files !== this.root.sourceFileCount ||
        this.bytes !== this.root.sourceBytes ||
        !this.labels ||
        this.inventory.digest() !== this.root.sourceFilesSha256
      )
        sourceEvidenceInvalid();
      this.closed = true;
      return { chunkCount: this.chunks };
    } catch (error) {
      this.destroy();
      throw error;
    }
  }
  destroy() {
    this.closed = true;
    this.inventory.destroy();
    this.current?.hash.destroy();
    this.current = undefined;
  }
}
