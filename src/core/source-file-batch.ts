/** Bounded binary envelope for small raw source files. Metadata uses the existing
 * exact UTF-16 codec; original file bytes are concatenated without base64. */
import { z } from "zod";
import {
  SOURCE_FILE_BATCH_LIMITS as limits,
  sourceFileInput,
} from "./contracts/mail-source-import.ts";
import { encodeArchiveMetadata, decodeArchiveMetadata } from "./archive-metadata.ts";
import { archiveSha256 } from "./archive-hash.ts";

const manifest = z
  .object({
    format: z.literal("senlo-source-file-batch-v1"),
    mode: z.enum(["inspect", "stage"]),
    files: z
      .array(sourceFileInput.extend({ size: z.number().int().min(0).max(limits.fileBytes) }))
      .min(1)
      .max(limits.files),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      new Set(value.files.map((file) => file.ordinal)).size !== value.files.length ||
      new Set(value.files.map((file) => file.path)).size !== value.files.length
    )
      ctx.addIssue({ code: "custom", message: "Batch file identities must be distinct." });
  });
export type SourceFileBatch = z.output<typeof manifest> & { bytes: readonly Uint8Array[] };
function invalid(): never {
  throw new Error("Source file batch is invalid or exceeds its bounds.");
}
function payloadSize(value: z.output<typeof manifest>) {
  return value.mode === "stage" ? value.files.reduce((sum, file) => sum + file.size, 0) : 0;
}
export function encodeSourceFileBatch(value: Omit<SourceFileBatch, "format">) {
  const metadata = manifest.parse({
      format: "senlo-source-file-batch-v1",
      mode: value.mode,
      files: value.files,
    }),
    header = encodeArchiveMetadata(metadata, limits.metadataBytes),
    total = 4 + header.length + payloadSize(metadata);
  if (
    total > limits.requestBytes ||
    value.bytes.length !== (value.mode === "stage" ? metadata.files.length : 0)
  )
    invalid();
  const result = new Uint8Array(total);
  new DataView(result.buffer).setUint32(0, header.length, true);
  result.set(header, 4);
  let offset = 4 + header.length;
  for (let i = 0; i < value.bytes.length; i++) {
    const bytes = value.bytes[i]!,
      file = metadata.files[i]!;
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.length !== file.size ||
      archiveSha256(bytes) !== file.sha256
    )
      invalid();
    result.set(bytes, offset);
    offset += bytes.length;
  }
  return result;
}
export function decodeSourceFileBatch(input: Uint8Array): SourceFileBatch {
  if (!(input instanceof Uint8Array) || input.length < 4 || input.length > limits.requestBytes)
    invalid();
  const length = new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true);
  if (length > limits.metadataBytes || length > input.length - 4) invalid();
  const metadata = manifest.parse(
    decodeArchiveMetadata(input.subarray(4, 4 + length), limits.metadataBytes),
  );
  if (4 + length + payloadSize(metadata) !== input.length) invalid();
  let offset = 4 + length;
  const bytes =
    metadata.mode === "stage"
      ? metadata.files.map((file) => {
          const value = input.subarray(offset, offset + file.size);
          offset += file.size;
          if (archiveSha256(value) !== file.sha256) invalid();
          return value;
        })
      : [];
  return { ...metadata, bytes };
}
