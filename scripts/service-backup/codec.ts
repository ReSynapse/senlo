import { createCipheriv, createDecipheriv } from "node:crypto";
import { TextDecoder } from "node:util";
import {
  LIMITS,
  MAGIC,
  deriveBackupKey,
  encodeJsonRecord,
  encodeValidatedRowRecord,
  headerAad,
  jsonRecordSchema,
  partHeaderSchema,
  partNonce,
  type FailureCode,
  type PartHeader,
  type PlaintextFrame,
  canonicalJson,
} from "./format.ts";

export const MAX_SEALED_PART_BYTES =
  MAGIC.length + 4 + LIMITS.headerBytes + LIMITS.dataPartPlaintextBytes + LIMITS.gcmTagBytes;
export const MAX_SEALED_MANIFEST_BYTES =
  MAGIC.length + 4 + LIMITS.headerBytes + LIMITS.manifestPlaintextBytes + LIMITS.gcmTagBytes;

/** Static errors only: neither malformed records nor provider metadata escape. */
export class BackupCodecError extends Error {
  constructor(
    readonly code: Extract<
      FailureCode,
      "corrupt_archive" | "unsupported_bound" | "authentication_failed"
    >,
  ) {
    super(`backup_${code}`);
    this.name = "BackupCodecError";
  }
}
function invalid(): never {
  throw new BackupCodecError("corrupt_archive");
}
function bounded(): never {
  throw new BackupCodecError("unsupported_bound");
}
function view(bytes: Uint8Array): Buffer {
  if (!(bytes instanceof Uint8Array)) invalid();
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
function parsedHeader(header: PartHeader): PartHeader {
  const parsed = partHeaderSchema.safeParse(header);
  if (!parsed.success) invalid();
  return parsed.data;
}
function recordFrame(record: Parameters<typeof encodeJsonRecord>[0]): Buffer {
  try {
    return encodeJsonRecord(record);
  } catch (error) {
    if (error instanceof Error && error.message === "backup_record_too_large") bounded();
    invalid();
  }
}

/** key is the independently provided backup key, not an already derived AES key.
 * Stateless primitive: the coordinator must allocate fresh backup ID/salt and
 * never reseal a used sequence; LocalArchiveFiles refuses existing filenames. */
export function sealPart(header: PartHeader, plaintext: Uint8Array, key: Uint8Array): Buffer {
  const parsed = parsedHeader(header),
    bytes = view(plaintext);
  if (bytes.byteLength > LIMITS.dataPartPlaintextBytes) bounded();
  if (bytes.byteLength !== parsed.plaintextBytes) invalid();
  if (!(key instanceof Uint8Array) || key.byteLength !== LIMITS.backupKeyBytes)
    throw new BackupCodecError("authentication_failed");
  const aad = headerAad(parsed);
  const derived = deriveBackupKey(key, Buffer.from(parsed.saltBase64, "base64"), parsed.backupId);
  try {
    const cipher = createCipheriv("aes-256-gcm", derived, partNonce(parsed.sequence));
    cipher.setAAD(aad, { plaintextLength: bytes.byteLength });
    const ciphertext = cipher.update(bytes),
      final = cipher.final();
    if (final.byteLength !== 0) invalid();
    return Buffer.concat([aad, ciphertext, cipher.getAuthTag()]);
  } finally {
    derived.fill(0);
  }
}

/** Authenticate completely before returning any plaintext. Exact canonical AAD,
 * ciphertext length and tag reject duplicate JSON fields, truncation and tails. */
export function openPart(
  sealed: Uint8Array,
  key: Uint8Array,
): { header: PartHeader; plaintext: Buffer } {
  const bytes = view(sealed);
  if (bytes.byteLength > MAX_SEALED_PART_BYTES) bounded();
  if (bytes.byteLength < MAGIC.length + 4 + LIMITS.gcmTagBytes) invalid();
  if (!bytes.subarray(0, MAGIC.length).equals(MAGIC)) invalid();
  const headerBytes = bytes.readUInt32BE(MAGIC.length);
  if (headerBytes < 1 || headerBytes > LIMITS.headerBytes) invalid();
  const aadEnd = MAGIC.length + 4 + headerBytes;
  if (aadEnd + LIMITS.gcmTagBytes > bytes.byteLength) invalid();
  let parsed: PartHeader;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(MAGIC.length + 4, aadEnd),
    );
    const checked = partHeaderSchema.safeParse(JSON.parse(json));
    if (!checked.success) invalid();
    parsed = checked.data;
    if (!headerAad(parsed).equals(bytes.subarray(0, aadEnd))) invalid();
  } catch {
    invalid();
  }
  if (aadEnd + parsed.plaintextBytes + LIMITS.gcmTagBytes !== bytes.byteLength) invalid();
  if (!(key instanceof Uint8Array) || key.byteLength !== LIMITS.backupKeyBytes)
    throw new BackupCodecError("authentication_failed");
  const derived = deriveBackupKey(key, Buffer.from(parsed.saltBase64, "base64"), parsed.backupId);
  let plaintext: Buffer | undefined;
  try {
    const decipher = createDecipheriv("aes-256-gcm", derived, partNonce(parsed.sequence));
    decipher.setAAD(bytes.subarray(0, aadEnd), { plaintextLength: parsed.plaintextBytes });
    decipher.setAuthTag(bytes.subarray(bytes.byteLength - LIMITS.gcmTagBytes));
    plaintext = decipher.update(bytes.subarray(aadEnd, bytes.byteLength - LIMITS.gcmTagBytes));
    const final = decipher.final();
    if (final.byteLength !== 0 || plaintext.byteLength !== parsed.plaintextBytes) invalid();
    return { header: parsed, plaintext };
  } catch {
    plaintext?.fill(0);
    throw new BackupCodecError("authentication_failed");
  } finally {
    derived.fill(0);
  }
}

export function encodeFrame(frame: PlaintextFrame): Buffer {
  if (frame.tag === 1) {
    return recordFrame(frame.record);
  }
  if (frame.tag !== 2) invalid();
  const bytes = view(frame.bytes);
  if (bytes.byteLength < 1) invalid();
  if (bytes.byteLength > LIMITS.objectChunkBytes) bounded();
  const prefix = Buffer.alloc(5);
  prefix[0] = 2;
  prefix.writeUInt32BE(bytes.byteLength, 1);
  return Buffer.concat([prefix, bytes]);
}

/** Per-part framing only. Cross-part table/object order, counts and hashes belong
 * to the coordinator, which carries exactly one current table/object state. */
export function* decodeFramesWithBytes(
  plaintext: Uint8Array,
): Iterable<{ frame: PlaintextFrame; encoded: Uint8Array }> {
  const bytes = view(plaintext);
  if (bytes.byteLength > LIMITS.dataPartPlaintextBytes) bounded();
  let offset = 0;
  while (offset < bytes.byteLength) {
    if (bytes.byteLength - offset < 5) invalid();
    const tag = bytes[offset],
      length = bytes.readUInt32BE(offset + 1);
    if (length < 1 || length > bytes.byteLength - offset - 5) invalid();
    const body = bytes.subarray(offset + 5, offset + 5 + length);
    if (tag === 1) {
      if (length + 5 > LIMITS.encodedRowBytes) bounded();
      let frame: PlaintextFrame;
      try {
        const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
        const parsed = jsonRecordSchema.safeParse(JSON.parse(decoded));
        if (
          parsed.success &&
          length + 5 >
            (parsed.data.kind === "row" ? LIMITS.encodedRowBytes : LIMITS.objectMetadataBytes)
        )
          bounded();
        if (!parsed.success) invalid();
        if (parsed.data.kind === "row") {
          if (
            !encodeValidatedRowRecord(parsed.data).equals(
              bytes.subarray(offset, offset + 5 + length),
            )
          )
            invalid();
        } else if (canonicalJson(parsed.data) !== decoded) invalid();
        frame = { tag: 1, record: parsed.data };
      } catch (error) {
        if (error instanceof BackupCodecError) throw error;
        invalid();
      }
      yield { frame, encoded: bytes.subarray(offset, offset + 5 + length) };
    } else if (tag === 2) {
      if (length > LIMITS.objectChunkBytes) bounded();
      yield {
        frame: { tag: 2, bytes: Buffer.from(body) },
        encoded: bytes.subarray(offset, offset + 5 + length),
      };
    } else invalid();
    offset += 5 + length;
  }
}

/** Yielded frames own their data exactly as before. The separate internal view
 * iterator above additionally borrows canonical bytes for synchronous hashing;
 * callers must not retain or mutate that encoded view. */
export function* decodeFrames(plaintext: Uint8Array): Iterable<PlaintextFrame> {
  for (const { frame } of decodeFramesWithBytes(plaintext)) yield frame;
}
