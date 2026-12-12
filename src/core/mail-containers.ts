/** Read-only expansion of provider export containers (Google Takeout .zip/.tgz,
 * zipped EML folders) into ranged archive files. No platform imports: the
 * caller injects decompression (browsers: DecompressionStream). Nothing is
 * extracted to storage; compressed members are re-read forward on demand. */
import { ApiError } from "./api/client.ts";
import { MAX_IMPORT_MESSAGE_BYTES } from "./contracts/mail-transfer.ts";
import type { ArchiveFile } from "./mail-archive.ts";

export type Inflate = (
  format: "gzip" | "deflate-raw",
  input: AsyncIterable<Uint8Array>,
) => AsyncIterable<Uint8Array>;
export interface ExpandedSelection {
  files: ArchiveFile[];
  /** Container members that cannot be read (encrypted, unsupported method, unsafe path). */
  skipped: string[];
}

const READ_CHUNK = 1024 * 1024;
/** One message plus scanner look-ahead stays readable without restarting a stream. */
const KEEP_BEHIND = MAX_IMPORT_MESSAGE_BYTES + 2 * READ_CHUNK;
const MAX_DIRECTORY_BYTES = 64 * 1024 * 1024;
const MAX_MEMBERS = 1_000_000;
const utf8 = new TextDecoder(),
  strict = new TextDecoder("utf-8", { fatal: true });

const fail = (message: string): never => {
  throw new ApiError(422, "invalid_archive", message);
};
function cancelled(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Archive operation cancelled."), { name: "AbortError" });
}
export function isContainer(path: string) {
  return /\.(?:zip|tgz|tar\.gz)$/i.test(path);
}
function safeMember(name: string) {
  const normalized = name.replaceAll("\\", "/").replace(/^\.\/+/, "");
  const parts = normalized.split("/");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[a-z]:/i.test(normalized) ||
    // oxlint-disable-next-line no-control-regex -- reject untrusted member path controls.
    /[\x00-\x1f\x7f]/.test(normalized) ||
    parts.some((part) => part === "..")
  )
    return null;
  return parts.filter((part) => part && part !== ".").join("/") || null;
}

async function* rangeChunks(file: ArchiveFile, start: number, end: number, signal?: AbortSignal) {
  for (let offset = start; offset < end; offset += READ_CHUNK) {
    cancelled(signal);
    const bytes = await file.read(offset, Math.min(end, offset + READ_CHUNK));
    if (!bytes.length) fail("An archive file was truncated or changed while reading.");
    yield bytes;
  }
}
async function* slice(source: AsyncIterable<Uint8Array>, offset: number, length: number) {
  let position = 0;
  const end = offset + length;
  for await (const chunk of source) {
    const chunkEnd = position + chunk.length;
    if (chunkEnd > offset) {
      yield chunk.subarray(Math.max(0, offset - position), Math.min(chunk.length, end - position));
      if (chunkEnd >= end) return;
    }
    position = chunkEnd;
  }
}

/** A forward stream presented as a ranged file. Reads within the retained
 * window are served from memory; an earlier read restarts the stream. */
export function streamedFile(
  path: string,
  size: number,
  lastModified: number,
  open: () => AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): ArchiveFile {
  let iterator: AsyncIterator<Uint8Array> | null = null,
    position = 0,
    chunks: { start: number; bytes: Uint8Array }[] = [];
  async function restart() {
    await iterator?.return?.();
    iterator = open()[Symbol.asyncIterator]();
    position = 0;
    chunks = [];
  }
  return {
    path,
    size,
    lastModified,
    async read(start, end) {
      cancelled(signal);
      if (start < 0 || end < start || end > size) fail("Archive member offsets are invalid.");
      if (start === end) return new Uint8Array();
      if (!iterator || start < (chunks[0]?.start ?? position)) await restart();
      while (position < end) {
        cancelled(signal);
        const next = await iterator!.next();
        if (next.done) fail(`${path} ended early. The archive may be incomplete or damaged.`);
        const bytes = next.value;
        if (!bytes.length) continue;
        chunks.push({ start: position, bytes });
        position += bytes.length;
      }
      const output = new Uint8Array(end - start);
      for (const chunk of chunks) {
        const chunkEnd = chunk.start + chunk.bytes.length;
        if (chunkEnd <= start || chunk.start >= end) continue;
        const from = Math.max(start, chunk.start),
          to = Math.min(end, chunkEnd);
        output.set(chunk.bytes.subarray(from - chunk.start, to - chunk.start), from - start);
      }
      const limit = position - KEEP_BEHIND;
      while (chunks.length > 1 && chunks[0]!.start + chunks[0]!.bytes.length <= limit)
        chunks.shift();
      return output;
    },
  };
}

function view(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
function u64(data: DataView, offset: number) {
  const value = data.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail("ZIP sizes exceed the supported range.");
  return Number(value);
}
async function exact(file: ArchiveFile, start: number, end: number) {
  if (start < 0 || end > file.size || end < start) fail(`${file.path} is truncated or damaged.`);
  const bytes = await file.read(start, end);
  if (bytes.length !== end - start) fail(`${file.path} is truncated or changed while reading.`);
  return bytes;
}

const noInflate = (): never =>
  fail("This browser can't open compressed archives. Extract the file first, then choose it.");
async function zipMembers(
  zip: ArchiveFile,
  inflate: Inflate | undefined,
  signal: AbortSignal | undefined,
  result: ExpandedSelection,
) {
  const tailStart = Math.max(0, zip.size - (22 + 65535)),
    tail = await exact(zip, tailStart, zip.size),
    tailView = view(tail);
  let eocd = -1;
  for (let index = tail.length - 22; index >= 0; index--)
    if (tailView.getUint32(index, true) === 0x06054b50) {
      eocd = index;
      break;
    }
  if (eocd < 0) return fail(`${zip.path} is not a complete ZIP file.`);
  if (tailView.getUint16(eocd + 4, true) !== 0 || tailView.getUint16(eocd + 6, true) !== 0)
    fail(`${zip.path} is part of a multi-disk ZIP. Download it as one file.`);
  let count = tailView.getUint16(eocd + 10, true),
    directorySize = tailView.getUint32(eocd + 12, true),
    directoryOffset = tailView.getUint32(eocd + 16, true);
  const absolute = tailStart + eocd;
  if (absolute >= 20) {
    const locator = view(await exact(zip, absolute - 20, absolute));
    if (locator.getUint32(0, true) === 0x07064b50) {
      const recordOffset = u64(locator, 8),
        record = view(await exact(zip, recordOffset, recordOffset + 56));
      if (record.getUint32(0, true) !== 0x06064b50) fail(`${zip.path} has a damaged ZIP64 record.`);
      count = u64(record, 32);
      directorySize = u64(record, 40);
      directoryOffset = u64(record, 48);
    }
  }
  if (count > MAX_MEMBERS || directorySize > MAX_DIRECTORY_BYTES)
    fail(`${zip.path} lists too many files. Export only Mail, or split the export.`);
  const directory = await exact(zip, directoryOffset, directoryOffset + directorySize),
    table = view(directory);
  let position = 0;
  for (let index = 0; index < count; index++) {
    cancelled(signal);
    if (position + 46 > directory.length || table.getUint32(position, true) !== 0x02014b50)
      fail(`${zip.path} has a damaged file list.`);
    const flags = table.getUint16(position + 8, true),
      method = table.getUint16(position + 10, true),
      nameLength = table.getUint16(position + 28, true),
      extraLength = table.getUint16(position + 30, true),
      commentLength = table.getUint16(position + 32, true);
    let compressed = table.getUint32(position + 20, true),
      size = table.getUint32(position + 24, true),
      local = table.getUint32(position + 42, true);
    const nameBytes = directory.subarray(position + 46, position + 46 + nameLength);
    let extra = position + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const id = table.getUint16(extra, true),
        length = table.getUint16(extra + 2, true);
      if (id === 0x0001) {
        let field = extra + 4;
        if (size === 0xffffffff) {
          size = u64(table, field);
          field += 8;
        }
        if (compressed === 0xffffffff) {
          compressed = u64(table, field);
          field += 8;
        }
        if (local === 0xffffffff) local = u64(table, field);
      }
      extra += 4 + length;
    }
    position = extraEnd + commentLength;
    let rawName: string;
    try {
      rawName = flags & 0x800 ? strict.decode(nameBytes) : utf8.decode(nameBytes);
    } catch {
      rawName = utf8.decode(nameBytes);
    }
    if (rawName.endsWith("/")) continue;
    const name = safeMember(rawName),
      label = `${zip.path}/${name ?? rawName}`;
    if (!name || flags & 1 || (method !== 0 && method !== 8)) {
      result.skipped.push(label);
      continue;
    }
    const header = view(await exact(zip, local, local + 30));
    if (header.getUint32(0, true) !== 0x04034b50) fail(`${zip.path} has a damaged file entry.`);
    const dataStart = local + 30 + header.getUint16(26, true) + header.getUint16(28, true);
    if (dataStart + compressed > zip.size) fail(`${zip.path} is truncated.`);
    const path = `${zip.path}/${name}`;
    if (method === 0)
      result.files.push({
        path,
        size,
        lastModified: zip.lastModified,
        read: (start, end) => {
          if (start < 0 || end < start || end > size) fail("Archive member offsets are invalid.");
          return zip.read(dataStart + start, dataStart + end);
        },
      });
    else {
      const run = inflate ?? noInflate;
      result.files.push(
        streamedFile(
          path,
          size,
          zip.lastModified,
          () => run("deflate-raw", rangeChunks(zip, dataStart, dataStart + compressed, signal)),
          signal,
        ),
      );
    }
  }
}

/** Sequential byte reader for the one-pass tar listing. */
class Cursor {
  private buffer = new Uint8Array();
  private iterator: AsyncIterator<Uint8Array>;
  offset = 0;
  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }
  private async fill(length: number) {
    while (this.buffer.length < length) {
      const next = await this.iterator.next();
      if (next.done) return false;
      const joined = new Uint8Array(this.buffer.length + next.value.length);
      joined.set(this.buffer);
      joined.set(next.value, this.buffer.length);
      this.buffer = joined;
    }
    return true;
  }
  async take(length: number) {
    if (!(await this.fill(length))) return null;
    const bytes = this.buffer.slice(0, length);
    this.buffer = this.buffer.subarray(length);
    this.offset += length;
    return bytes;
  }
  async skip(length: number) {
    let remaining = length;
    while (remaining > 0) {
      if (!this.buffer.length && !(await this.fill(1))) return false;
      const step = Math.min(remaining, this.buffer.length);
      this.buffer = this.buffer.subarray(step);
      remaining -= step;
      this.offset += step;
    }
    return true;
  }
  close() {
    void this.iterator.return?.();
  }
}
function tarText(bytes: Uint8Array) {
  const end = bytes.indexOf(0);
  return utf8.decode(end < 0 ? bytes : bytes.subarray(0, end));
}
function tarNumber(bytes: Uint8Array) {
  if (bytes[0]! & 0x80) {
    let value = 0;
    for (let index = 1; index < bytes.length; index++) value = value * 256 + bytes[index]!;
    return value;
  }
  const text = tarText(bytes).trim();
  return text ? Number.parseInt(text, 8) : 0;
}
function paxRecords(bytes: Uint8Array) {
  const records = new Map<string, string>(),
    text = utf8.decode(bytes);
  let position = 0;
  while (position < text.length) {
    const space = text.indexOf(" ", position),
      length = Number.parseInt(text.slice(position, space), 10);
    if (space < 0 || !Number.isSafeInteger(length) || length <= 0) break;
    const record = text.slice(space + 1, position + length - 1),
      equals = record.indexOf("=");
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    position += length;
  }
  return records;
}
async function tarMembers(
  archive: ArchiveFile,
  inflate: Inflate,
  signal: AbortSignal | undefined,
  result: ExpandedSelection,
) {
  const open = () => inflate("gzip", rangeChunks(archive, 0, archive.size, signal));
  const cursor = new Cursor(open());
  let longName: string | null = null,
    pax = new Map<string, string>();
  try {
    for (;;) {
      cancelled(signal);
      const header = await cursor.take(512);
      if (!header) fail(`${archive.path} ended early. Download it again.`);
      if (header!.every((byte) => byte === 0)) break;
      const block = header!,
        type = String.fromCharCode(block[156]!),
        prefix = tarText(block.subarray(345, 500));
      let size = tarNumber(block.subarray(124, 136));
      if (pax.has("size")) size = Number(pax.get("size"));
      if (!Number.isSafeInteger(size) || size < 0) fail(`${archive.path} has a damaged entry.`);
      const padded = Math.ceil(size / 512) * 512;
      if (type === "L" || type === "x" || type === "g") {
        const data = await cursor.take(padded);
        if (!data) fail(`${archive.path} ended early. Download it again.`);
        if (type === "L") longName = tarText(data!.subarray(0, size));
        else if (type === "x") pax = paxRecords(data!.subarray(0, size));
        continue;
      }
      const rawName =
        pax.get("path") ??
        longName ??
        (prefix ? `${prefix}/${tarText(block.subarray(0, 100))}` : tarText(block.subarray(0, 100)));
      longName = null;
      pax = new Map();
      const dataOffset = cursor.offset;
      if (!(await cursor.skip(padded))) fail(`${archive.path} ended early. Download it again.`);
      if (type !== "0" && type !== "\0" && type !== "7") continue;
      const name = safeMember(rawName);
      if (!name) {
        result.skipped.push(`${archive.path}/${rawName}`);
        continue;
      }
      result.files.push(
        streamedFile(
          `${archive.path}/${name}`,
          size,
          archive.lastModified,
          () => slice(open(), dataOffset, size),
          signal,
        ),
      );
    }
  } finally {
    cursor.close();
  }
}

/** Expands .zip/.tgz selections; other files pass through unchanged. */
export async function expandContainers(
  selected: readonly ArchiveFile[],
  options: { inflate?: Inflate; signal?: AbortSignal },
): Promise<ExpandedSelection> {
  const result: ExpandedSelection = { files: [], skipped: [] };
  for (const file of selected) {
    cancelled(options.signal);
    if (!isContainer(file.path)) {
      result.files.push(file);
      continue;
    }
    if (/\.zip$/i.test(file.path)) await zipMembers(file, options.inflate, options.signal, result);
    else await tarMembers(file, options.inflate ?? noInflate, options.signal, result);
  }
  return result;
}
