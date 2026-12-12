/** Operator-local SHA256 compression and durable block checkpoints. The wire
 * format intentionally matches the established SHA256 words/byte-count codec;
 * no external hashing library is loaded by the offline operator. */
import { z } from "zod";
const ARCHIVE_CHUNK_BYTES = 1048576;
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
const INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const rotate = (value: number, n: number) => (value >>> n) | (value << (32 - n));
export class ArchiveBlockSha256 {
  private readonly words = new Uint32Array(INITIAL);
  private readonly schedule = new Uint32Array(64);
  private readonly buffer = new Uint8Array(64);
  private position = 0;
  private bytes = 0;
  private closed = false;
  constructor(saved?: ArchiveBlockSha256State) {
    if (saved) {
      const value = archiveBlockSha256State.parse(saved);
      if (value.bytes === 0 && value.words.some((word, index) => word !== INITIAL[index]))
        throw new Error("Initial archive hash state is invalid.");
      this.words.set(value.words);
      this.bytes = value.bytes;
    }
  }
  private compress(bytes: Uint8Array, offset: number) {
    const w = this.schedule;
    for (let i = 0; i < 16; i++) {
      const at = offset + i * 4;
      w[i] =
        ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>>
        0;
    }
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!,
        b = w[i - 2]!,
        s0 = rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3),
        s1 = rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = this.words[0]!,
      b = this.words[1]!,
      c = this.words[2]!,
      d = this.words[3]!,
      e = this.words[4]!,
      f = this.words[5]!,
      g = this.words[6]!,
      h = this.words[7]!;
    for (let i = 0; i < 64; i++) {
      const s1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25),
        choose = (e & f) ^ (~e & g),
        t1 = (h + s1 + choose + K[i]! + w[i]!) >>> 0,
        s0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22),
        majority = (a & b) ^ (a & c) ^ (b & c),
        t2 = (s0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    const next = [a, b, c, d, e, f, g, h];
    for (let i = 0; i < 8; i++) this.words[i] = (this.words[i]! + next[i]!) >>> 0;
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
    this.bytes += bytes.length;
    let offset = 0;
    if (this.position) {
      const take = Math.min(64 - this.position, bytes.length);
      this.buffer.set(bytes.subarray(0, take), this.position);
      this.position += take;
      offset = take;
      if (this.position === 64) {
        this.compress(this.buffer, 0);
        this.position = 0;
        this.buffer.fill(0);
      }
    }
    while (offset + 64 <= bytes.length) {
      this.compress(bytes, offset);
      offset += 64;
    }
    if (offset < bytes.length) {
      this.buffer.set(bytes.subarray(offset), this.position);
      this.position += bytes.length - offset;
    }
  }
  checkpoint(): ArchiveBlockSha256State {
    if (this.closed || this.position !== 0 || this.bytes % 64 !== 0)
      throw new Error("Archive hash checkpoints require an open block boundary.");
    return archiveBlockSha256State.parse({
      format: "noble-sha256-2.4.0-block-v1",
      bytes: this.bytes,
      words: Array.from(this.words),
    });
  }
  digest() {
    if (this.closed) throw new Error("Archive hash is closed.");
    this.closed = true;
    try {
      this.buffer[this.position] = 0x80;
      this.buffer.fill(0, this.position + 1);
      if (this.position >= 56) {
        this.compress(this.buffer, 0);
        this.buffer.fill(0);
      }
      new DataView(this.buffer.buffer).setBigUint64(56, BigInt(this.bytes) * 8n, false);
      this.compress(this.buffer, 0);
      return Array.from(this.words, (word) => word.toString(16).padStart(8, "0")).join("");
    } finally {
      this.destroy();
    }
  }
  destroy() {
    this.closed = true;
    this.words.fill(0);
    this.schedule.fill(0);
    this.buffer.fill(0);
    this.position = 0;
    this.bytes = 0;
  }
}
