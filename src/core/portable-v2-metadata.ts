import { ArchiveSha256, archiveSha256, ARCHIVE_CHUNK_BYTES } from "./archive-hash.ts";
import {
  encodeArchiveMetadata,
  decodeArchiveMetadata,
  utf16Bytes,
  utf16String,
} from "./archive-metadata.ts";
import {
  archiveV2Descriptor,
  archiveV2Evidence,
  archiveV2WireDescriptor,
  archiveV2WireEvidence,
  archiveV2AttachmentIndex,
  archiveV2AttachmentIndexEntry,
  archiveV2AttachmentMetadata,
  archiveV2ObjectBound,
  PORTABLE_V2_LIMITS,
  type ArchiveV2Descriptor,
  type ArchiveV2Evidence,
  type ArchiveV2WireDescriptor,
  type ArchiveV2WireEvidence,
  type ArchiveV2AttachmentIndex,
  type ArchiveV2Role,
} from "./contracts/mail-archive-v2.ts";
import type { ArchiveV2ByteSource } from "./portable-v2-writer.ts";

function invalid(): never {
  throw new Error("Portable metadata is inconsistent or exceeds its bound.");
}
export function archiveV2PreviewTime(value: string) {
  const time = new Date(value);
  if (!Number.isFinite(time.getTime())) invalid();
  return time.toISOString();
}
const listFields = new Set(["headerTo", "replyTo", "inReplyTo", "references"]);
/** Fail on the first malformed list item before a schema can accumulate an
 * archive-sized issue list. Full cross-field validation still runs afterward. */
function read(bytes: Uint8Array, role: ArchiveV2Role) {
  return decodeArchiveMetadata(bytes, archiveV2ObjectBound(role), (path, value) => {
    if (
      role === "descriptor" &&
      path.length === 3 &&
      path[0] === "message" &&
      typeof path[2] === "number" &&
      listFields.has(String(path[1]))
    ) {
      const name = path[1] as "headerTo" | "replyTo" | "inReplyTo" | "references";
      if (
        path[2] >= 250_000 ||
        typeof value !== "string" ||
        value.length > (name === "headerTo" || name === "replyTo" ? 320 : 998) ||
        !archiveV2Descriptor.shape.message.shape[name].safeParse([value]).success
      )
        invalid();
    }
    if (
      role === "attachment-index" &&
      path.length === 1 &&
      typeof path[0] === "number" &&
      (path[0] >= PORTABLE_V2_LIMITS.attachments ||
        !archiveV2AttachmentIndexEntry.safeParse(value).success)
    )
      invalid();
    if (
      role === "evidence" &&
      path.length === 2 &&
      path[0] === "labels" &&
      typeof path[1] === "number" &&
      (path[1] >= 1000 || !archiveV2Evidence.shape.labels.safeParse([value]).success)
    )
      invalid();
  });
}
export const decodeV2Descriptor = (bytes: Uint8Array) =>
  archiveV2WireDescriptor.parse(read(bytes, "descriptor"));
export const decodeV2Evidence = (bytes: Uint8Array) =>
  archiveV2WireEvidence.parse(read(bytes, "evidence"));
export const decodeV2AttachmentIndex = (bytes: Uint8Array) =>
  archiveV2AttachmentIndex.parse(read(bytes, "attachment-index"));
export const decodeV2AttachmentMetadata = (bytes: Uint8Array) =>
  archiveV2AttachmentMetadata.parse(read(bytes, "attachment-metadata"));
export function descriptorFromParts(
  wire: ArchiveV2WireDescriptor,
  index: ArchiveV2AttachmentIndex,
  files: ArchiveV2Descriptor["attachments"],
) {
  if (
    wire.attachmentIndex.count !== index.length ||
    files.length !== index.length ||
    files.some(
      (file, i) =>
        file.id !== index[i]!.id ||
        file.size !== index[i]!.size ||
        file.sha256 !== index[i]!.sha256,
    )
  )
    invalid();
  const { attachmentIndex: _, ...rest } = wire;
  return archiveV2Descriptor.parse({ ...rest, attachments: files });
}
export function evidenceFromParts(wire: ArchiveV2WireEvidence, bytes: Uint8Array) {
  if (bytes.length !== wire.metadata.size || archiveSha256(bytes) !== wire.metadata.sha256)
    invalid();
  return archiveV2Evidence.parse({ ...wire, metadata: utf16String(bytes) });
}
function binarySource(role: ArchiveV2Role, id: string | null, value: unknown): ArchiveV2ByteSource {
  const bytes = encodeArchiveMetadata(value, archiveV2ObjectBound(role));
  return {
    role,
    id,
    size: bytes.length,
    sha256: archiveSha256(bytes),
    async read(start, end) {
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        start < 0 ||
        end < start ||
        end > bytes.length ||
        end - start > ARCHIVE_CHUNK_BYTES
      )
        invalid();
      return new Uint8Array(bytes.subarray(start, end));
    },
  };
}
function sourceText(value: string): ArchiveV2ByteSource {
  if (value.length * 2 > PORTABLE_V2_LIMITS.sourceMetadataBytes) invalid();
  const hash = new ArchiveSha256();
  try {
    for (let start = 0; start < value.length * 2; start += ARCHIVE_CHUNK_BYTES)
      hash.update(
        utf16Bytes(value, start, Math.min(value.length * 2, start + ARCHIVE_CHUNK_BYTES)),
      );
    return {
      role: "source-metadata",
      id: null,
      size: value.length * 2,
      sha256: hash.digest(),
      async read(start, end) {
        if (end - start > ARCHIVE_CHUNK_BYTES) invalid();
        return utf16Bytes(value, start, end);
      },
    };
  } finally {
    hash.destroy();
  }
}
/** Own one bounded message's metadata. No mailbox-wide inventory or file map.
 * File metadata is encoded one at a time; source strings produce <=1MiB reads. */
export function prepareArchiveV2Metadata(
  input: Omit<ArchiveV2Descriptor, "sourceEvidence">,
  source: ArchiveV2Evidence | null,
) {
  const evidence = source === null ? null : archiveV2Evidence.parse(source);
  const metadata = evidence ? sourceText(evidence.metadata) : null;
  const evidencePacket =
    evidence && metadata
      ? binarySource("evidence", null, {
          ...evidence,
          metadata: { size: metadata.size, sha256: metadata.sha256 },
        })
      : null;
  return preparedMetadata(input, evidencePacket, metadata);
}
/** Export adapters can keep an already declared opaque source string lazy.
 * The writer still hashes its actual bytes, and reader preflight validates its
 * complete semantics before any import port is available. */
export function prepareArchiveV2MetadataParts(
  input: Omit<ArchiveV2Descriptor, "sourceEvidence">,
  evidence: ArchiveV2WireEvidence | null,
  source: ArchiveV2ByteSource | null,
) {
  const wire = evidence === null ? null : archiveV2WireEvidence.parse(evidence);
  if (
    wire === null
      ? source !== null
      : !source ||
        source.role !== "source-metadata" ||
        source.id !== null ||
        source.size !== wire.metadata.size ||
        source.sha256 !== wire.metadata.sha256 ||
        wire.sha256 !== input.eml.sha256 ||
        wire.size !== input.eml.size ||
        input.eml.kind !== "original"
  )
    invalid();
  return preparedMetadata(
    input,
    wire ? binarySource("evidence", null, wire) : null,
    source ? { ...source } : null,
  );
}
function preparedMetadata(
  input: Omit<ArchiveV2Descriptor, "sourceEvidence">,
  evidencePacket: ArchiveV2ByteSource | null,
  metadata: ArchiveV2ByteSource | null,
) {
  const descriptor = archiveV2Descriptor.parse({
    ...input,
    sourceEvidence: evidencePacket
      ? { size: evidencePacket.size, sha256: evidencePacket.sha256 }
      : null,
  });
  const index = archiveV2AttachmentIndex.parse(
    descriptor.attachments.map((file) => {
      const packet = binarySource("attachment-metadata", file.id, file);
      return {
        id: file.id,
        size: file.size,
        sha256: file.sha256,
        metadata: { size: packet.size, sha256: packet.sha256 },
      };
    }),
  );
  const indexPacket = binarySource("attachment-index", null, index);
  const { attachments: _, ...rest } = descriptor;
  const wire = archiveV2WireDescriptor.parse({
    ...rest,
    attachmentIndex: { count: index.length, size: indexPacket.size, sha256: indexPacket.sha256 },
  });
  const packet = binarySource("descriptor", null, wire);
  return {
    get descriptor() {
      return archiveV2Descriptor.parse(descriptor);
    },
    get wire() {
      return archiveV2WireDescriptor.parse(wire);
    },
    get index() {
      return archiveV2AttachmentIndex.parse(index);
    },
    beforeMime(): Iterable<ArchiveV2ByteSource> {
      return [
        packet,
        indexPacket,
        ...(evidencePacket && metadata ? [evidencePacket, metadata] : []),
      ].map((part) => ({ ...part }));
    },
    attachment(index: number): ArchiveV2ByteSource {
      const file = descriptor.attachments[index];
      if (!file) invalid();
      return binarySource("attachment-metadata", file.id, file);
    },
  };
}
