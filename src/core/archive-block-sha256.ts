/** Durable SHA256 checkpoints at full compression-block boundaries. This codec
 * deliberately pins noble 2.4.0's protected SHA256 state; upgrades require a new
 * reviewed codec. Checkpoints are trusted server state, never client authority. */
import { _SHA256 } from "@noble/hashes/sha2.js";
import { z } from "zod";
import { ARCHIVE_CHUNK_BYTES } from "./archive-hash.ts";
export const archiveBlockSha256State = z
  .object({
    format: z.literal("noble-sha256-2.4.0-block-v1"),
    bytes: z
      .number()
      .int()
      .nonnegative()
      .safe()
      .max(8 * 1024 ** 4)
      .multipleOf(64),
    words: z.array(z.number().int().min(0).max(0xffffffff)).length(8),
  })
  .strict();
export type ArchiveBlockSha256State = z.output<typeof archiveBlockSha256State>;
class BlockHash extends _SHA256 {
  constructor(saved?: ArchiveBlockSha256State) {
    super();
    if (saved) {
      const value = archiveBlockSha256State.parse(saved);
      if (value.bytes === 0 && this.get().some((word, index) => word >>> 0 !== value.words[index]))
        throw new Error("Initial archive hash state is invalid.");
      this.set(
        ...(value.words as [number, number, number, number, number, number, number, number]),
      );
      this.length = value.bytes;
      this.pos = 0;
      this.buffer.fill(0);
    }
  }
  checkpoint(): ArchiveBlockSha256State {
    if (this.finished || this.destroyed || this.pos !== 0 || this.length % 64 !== 0)
      throw new Error("Archive hash checkpoints require an open block boundary.");
    return archiveBlockSha256State.parse({
      format: "noble-sha256-2.4.0-block-v1",
      bytes: this.length,
      words: this.get().map((word) => word >>> 0),
    });
  }
}
export class ArchiveBlockSha256 {
  private engine: BlockHash;
  private bytes: number;
  private closed = false;
  constructor(saved?: ArchiveBlockSha256State) {
    this.engine = new BlockHash(saved);
    this.bytes = saved?.bytes ?? 0;
  }
  update(bytes: Uint8Array) {
    if (this.closed) throw new Error("Archive hash is closed.");
    if (
      !(bytes instanceof Uint8Array) ||
      bytes.length > ARCHIVE_CHUNK_BYTES ||
      !Number.isSafeInteger(this.bytes + bytes.length) ||
      this.bytes + bytes.length > 8 * 1024 ** 4
    ) {
      this.destroy();
      throw new Error("Archive hash chunk is invalid.");
    }
    this.engine.update(bytes);
    this.bytes += bytes.length;
  }
  checkpoint() {
    if (this.closed) throw new Error("Archive hash is closed.");
    return this.engine.checkpoint();
  }
  digest() {
    if (this.closed) throw new Error("Archive hash is closed.");
    this.closed = true;
    try {
      return Array.from(this.engine.digest(), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
      );
    } finally {
      this.engine.destroy();
    }
  }
  destroy() {
    this.closed = true;
    this.engine.destroy();
  }
}
