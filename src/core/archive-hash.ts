/** Incremental SHA256 shared by browser, Worker, Node and native archive paths.
 * Chunk checks happen before hashing and invalid input permanently fails the
 * current digest. Source bytes are consumed synchronously, never retained. */
import { sha256 } from "@noble/hashes/sha2.js";
export const ARCHIVE_CHUNK_BYTES = 1024 * 1024;
function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export class ArchiveSha256 {
  private readonly hash = sha256.create();
  private closed = false;
  private size = 0;
  update(bytes: Uint8Array): void {
    if (this.closed) throw new Error("Archive digest is closed.");
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.byteLength > ARCHIVE_CHUNK_BYTES ||
      !Number.isSafeInteger(this.size + bytes.byteLength)
    ) {
      this.destroy();
      throw new Error("Archive digest chunk is invalid.");
    }
    this.size += bytes.byteLength;
    this.hash.update(bytes);
  }
  digest(): string {
    if (this.closed) throw new Error("Archive digest is closed.");
    this.closed = true;
    return hex(this.hash.digest());
  }
  destroy(): void {
    this.closed = true;
    this.hash.destroy();
  }
}
export function archiveSha256(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array)) throw new Error("Archive digest input is invalid.");
  const hash = new ArchiveSha256();
  try {
    for (let offset = 0; offset < bytes.byteLength; offset += ARCHIVE_CHUNK_BYTES)
      hash.update(bytes.subarray(offset, offset + ARCHIVE_CHUNK_BYTES));
    return hash.digest();
  } finally {
    hash.destroy();
  }
}
