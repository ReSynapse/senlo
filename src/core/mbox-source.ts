/** MBOX quoting is a byte transform. Checkpoints retain constant-sized parser
 * state so a later canonical chunk can be read without rescanning a message. */
import { z } from "zod";
import type { ArchiveFile } from "./mail-archive.ts";
import { ARCHIVE_CHUNK_BYTES } from "./archive-hash.ts";
const FROM = Uint8Array.of(70, 114, 111, 109, 32);
export const mboxCursorSchema = z
  .object({
    offset: z.number().int().nonnegative().safe(),
    mode: z.number().int().min(0).max(3),
    matched: z.number().int().min(0).max(4),
    many: z.boolean(),
    pending: z.array(z.number().int().min(0).max(255)).max(6),
  })
  .strict();
export type MboxCursor = z.output<typeof mboxCursorSchema>;
class Quoter {
  mode: number;
  matched: number;
  many: boolean;
  output = new Uint8Array(7);
  length = 0;
  constructor(
    readonly dialect: "mboxrd" | "mboxo",
    cursor: MboxCursor,
  ) {
    this.mode = cursor.mode;
    this.matched = cursor.matched;
    this.many = cursor.many;
  }
  private emit(byte: number) {
    this.output[this.length++] = byte;
  }
  private end(byte: number) {
    this.emit(byte);
    this.mode = byte === 10 ? 0 : 1;
    this.matched = 0;
    this.many = false;
  }
  push(byte: number) {
    this.length = 0;
    if (this.mode === 0) {
      if (byte === 62) {
        this.mode = 2;
        this.many = false;
      } else this.end(byte);
    } else if (this.mode === 1) this.end(byte);
    else if (this.mode === 2) {
      if (byte === 62) {
        this.many = true;
        this.emit(62);
      } else if (byte === 70) {
        this.mode = 3;
        this.matched = 1;
      } else {
        this.emit(62);
        this.end(byte);
      }
    } else if (byte === FROM[this.matched]) {
      this.matched++;
      if (this.matched === 5) {
        if (this.dialect === "mboxo" && this.many) this.emit(62);
        for (const value of FROM) this.emit(value);
        this.mode = 1;
        this.matched = 0;
        this.many = false;
      }
    } else {
      this.emit(62);
      for (let i = 0; i < this.matched; i++) this.emit(FROM[i]!);
      this.end(byte);
    }
  }
  finish() {
    this.length = 0;
    if (this.mode === 2 || this.mode === 3) this.emit(62);
    if (this.mode === 3) for (let i = 0; i < this.matched; i++) this.emit(FROM[i]!);
    this.mode = 1;
    this.matched = 0;
    this.many = false;
  }
  cursor(offset: number, next: number): MboxCursor {
    return {
      offset,
      mode: this.mode,
      matched: this.matched,
      many: this.many,
      pending: Array.from(this.output.subarray(next, this.length)),
    };
  }
}
function cancelled(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("MBOX source read cancelled."), { name: "AbortError" });
}
export async function* mboxCanonicalChunks(
  file: ArchiveFile,
  options: {
    start: number;
    end: number;
    dialect: "mboxrd" | "mboxo";
    cursor?: MboxCursor;
    signal?: AbortSignal;
  },
): AsyncGenerator<{ bytes: Uint8Array; cursor: MboxCursor; next: MboxCursor }> {
  if (
    !Number.isSafeInteger(options.start) ||
    !Number.isSafeInteger(options.end) ||
    options.start < 0 ||
    options.end < options.start ||
    options.end > file.size
  )
    throw new Error("Invalid MBOX source span.");
  let cursor = options.cursor
      ? mboxCursorSchema.parse(options.cursor)
      : { offset: options.start, mode: 0, matched: 0, many: false, pending: [] },
    output = new Uint8Array(ARCHIVE_CHUNK_BYTES),
    used = 0,
    offset = cursor.offset;
  if (offset < options.start || offset > options.end || (cursor.mode !== 3 && cursor.matched !== 0))
    throw new Error("Invalid MBOX source checkpoint.");
  const quoter = new Quoter(options.dialect, cursor);
  for (const byte of cursor.pending) output[used++] = byte;
  for (let start = offset; start < options.end; start += 64 * 1024) {
    cancelled(options.signal);
    const end = Math.min(start + 64 * 1024, options.end),
      bytes = await file.read(start, end);
    cancelled(options.signal);
    if (!(bytes instanceof Uint8Array) || bytes.length !== end - start)
      throw new Error("MBOX source returned an incomplete range.");
    for (let index = 0; index < bytes.length;) {
      if (quoter.mode === 1 || (quoter.mode === 0 && bytes[index] !== 62)) {
        // Once a line cannot be quoted, its bytes pass through until LF.
        // Stop at output capacity: a checkpoint must retain the raw offset
        // and state of exactly the last consumed byte, not the whole run.
        const newline = bytes.indexOf(10, index),
          end = Math.min(newline < 0 ? bytes.length : newline + 1, index + output.length - used),
          length = end - index;
        output.set(bytes.subarray(index, end), used);
        used += length;
        offset += length;
        index = end;
        quoter.mode = bytes[index - 1] === 10 ? 0 : 1;
        quoter.matched = 0;
        quoter.many = false;
      } else if (quoter.mode === 2 && bytes[index] === 62) {
        // The first > remains held by mode2; each additional > is emitted
        // immediately, irrespective of whether a From-prefix follows later.
        let end = index + 1;
        const limit = Math.min(bytes.length, index + output.length - used);
        while (end < limit && bytes[end] === 62) end++;
        output.set(bytes.subarray(index, end), used);
        used += end - index;
        offset += end - index;
        index = end;
        quoter.many = true;
      } else if (
        quoter.mode === 2 &&
        bytes[index] === 70 &&
        bytes[index + 1] === 114 &&
        bytes[index + 2] === 111 &&
        bytes[index + 3] === 109 &&
        bytes[index + 4] === 32 &&
        output.length - used >= (quoter.dialect === "mboxo" && quoter.many ? 6 : 5)
      ) {
        // Consume the complete prefix only when its complete emission fits.
        // Otherwise the original push loop below preserves pending slices
        // when a chunk boundary falls inside the multi-byte From emission.
        if (quoter.dialect === "mboxo" && quoter.many) output[used++] = 62;
        output.set(FROM, used);
        used += FROM.length;
        index += FROM.length;
        offset += FROM.length;
        quoter.mode = 1;
        quoter.matched = 0;
        quoter.many = false;
      } else {
        const byte = bytes[index++]!;
        offset++;
        quoter.push(byte);
        for (let at = 0; at < quoter.length; at++) {
          output[used++] = quoter.output[at]!;
          if (used === output.length) {
            const next = quoter.cursor(offset, at + 1);
            yield { bytes: output, cursor, next };
            cancelled(options.signal);
            cursor = next;
            output = new Uint8Array(ARCHIVE_CHUNK_BYTES);
            used = 0;
          }
        }
      }
      if (used === output.length) {
        // Every bulk branch completes its whole emission. Quoter.output may
        // describe an earlier push, so slice at its length to record no pending
        // bytes; mode/matched/many already describe the last consumed input.
        const next = quoter.cursor(offset, quoter.length);
        yield { bytes: output, cursor, next };
        cancelled(options.signal);
        cursor = next;
        output = new Uint8Array(ARCHIVE_CHUNK_BYTES);
        used = 0;
      }
    }
  }
  quoter.finish();
  for (let at = 0; at < quoter.length; at++) {
    output[used++] = quoter.output[at]!;
    if (used === output.length) {
      const next = quoter.cursor(offset, at + 1);
      yield { bytes: output, cursor, next };
      cancelled(options.signal);
      cursor = next;
      output = new Uint8Array(ARCHIVE_CHUNK_BYTES);
      used = 0;
    }
  }
  cancelled(options.signal);
  if (used)
    yield { bytes: output.slice(0, used), cursor, next: quoter.cursor(offset, quoter.length) };
}
