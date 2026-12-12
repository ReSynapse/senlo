import type { ApiClient } from "./api/client.ts";
import { createArchiveApi, type ArchiveWait } from "./api/archive-rate-limit.ts";
import type { z } from "zod";
import type { ArchiveDigest } from "./mail-archive.ts";
import * as c from "./contracts/mail-export.ts";
import type { Mailbox } from "./contracts/mail.ts";

const text = new TextEncoder();
const MAX_VOLUME_BYTES = 64 * 1024 * 1024;
const MAX_VOLUME_FILES = 10000;
export interface ZipFile {
  path: string;
  bytes: Uint8Array;
}
function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
/** Portable stored ZIP, bounded by the caller; no platform or compression runtime. */
export function storedZip(files: readonly ZipFile[]) {
  if (files.length > 65535) throw new Error("ZIP volume contains too many files.");
  const locals: Uint8Array[] = [],
    central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = text.encode(file.path);
    if (
      name.length > 65535 ||
      file.path.startsWith("/") ||
      file.path.split("/").includes("..") ||
      file.path.includes("\\")
    )
      throw new Error("Unsafe ZIP path.");
    const crc = crc32(file.bytes);
    const local = new Uint8Array(30 + name.length),
      head = new DataView(local.buffer);
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(6, 0x800, true);
    head.setUint32(14, crc, true);
    head.setUint32(18, file.bytes.length, true);
    head.setUint32(22, file.bytes.length, true);
    head.setUint16(26, name.length, true);
    // DOS epoch 1980-01-01; source timestamps live in normalized metadata/MIME.
    head.setUint16(12, 33, true);
    local.set(name, 30);
    const entry = new Uint8Array(46 + name.length),
      row = new DataView(entry.buffer);
    row.setUint32(0, 0x02014b50, true);
    row.setUint16(4, 20, true);
    row.setUint16(6, 20, true);
    row.setUint16(8, 0x800, true);
    row.setUint16(14, 33, true);
    row.setUint32(16, crc, true);
    row.setUint32(20, file.bytes.length, true);
    row.setUint32(24, file.bytes.length, true);
    row.setUint16(28, name.length, true);
    row.setUint32(42, offset, true);
    entry.set(name, 46);
    locals.push(local, file.bytes);
    central.push(entry);
    offset += local.length + file.bytes.length;
  }
  const centralSize = central.reduce((sum, bytes) => sum + bytes.length, 0);
  if (offset + centralSize > 0xffffffff)
    throw new Error("ZIP64 is required; use smaller export volumes.");
  const end = new Uint8Array(22),
    tail = new DataView(end.buffer);
  tail.setUint32(0, 0x06054b50, true);
  tail.setUint16(8, files.length, true);
  tail.setUint16(10, files.length, true);
  tail.setUint32(12, centralSize, true);
  tail.setUint32(16, offset, true);
  const output = new Uint8Array(offset + centralSize + end.length);
  let position = 0;
  for (const chunk of [...locals, ...central, end]) {
    output.set(chunk, position);
    position += chunk.length;
  }
  return output;
}
function token(value: string) {
  return encodeURIComponent(value).replace(/\./g, "%2E");
}
function ensureActive(signal?: AbortSignal) {
  if (signal?.aborted)
    throw new Error("Export cancelled. Earlier volumes are incomplete without a final manifest.");
}
function failChanged(): never {
  throw new Error(
    "Mailbox changed during export. Keep earlier volumes separate and start a fresh export; no complete manifest was produced.",
  );
}
export async function inventory(api: ApiClient, id: string, signal?: AbortSignal) {
  let mailbox: Mailbox | null = null,
    totalCount: number | null = null,
    cursor: string | null = null;
  const entries: c.ExportInventoryEntry[] = [],
    ids = new Set<string>(),
    cursors = new Set<string>();
  do {
    ensureActive(signal);
    const page: z.output<typeof c.listMailboxExport.response> = await api.call(
      c.listMailboxExport,
      { params: { id }, query: cursor ? { cursor } : {}, signal },
    );
    if (
      mailbox &&
      (JSON.stringify(mailbox) !== JSON.stringify(page.mailbox) || totalCount !== page.totalCount)
    )
      failChanged();
    mailbox = page.mailbox;
    totalCount = page.totalCount;
    for (const entry of page.entries) {
      if (ids.has(entry.id)) failChanged();
      ids.add(entry.id);
      entries.push(entry);
    }
    cursor = page.nextCursor;
    if (cursor && (cursors.has(cursor) || !page.entries.length)) failChanged();
    if (cursor) cursors.add(cursor);
  } while (cursor);
  if (entries.length !== totalCount) failChanged();
  return { mailbox: mailbox!, totalCount: totalCount!, entries };
}
export interface ExportVolume {
  filename: string;
  bytes: Uint8Array;
  index: number;
  finalVolume: boolean;
}
interface FileTask {
  path: string;
  size: number;
  sha256: string;
  read(): Promise<Uint8Array>;
}

/** Only one volume's bodies are retained. Caller must save/release that volume
 * before asking for the next. Manifests retain paths/hashes, never mail bodies.
 */
export async function createPortableExport(
  rawApi: ApiClient,
  options: {
    mailboxId: string;
    exportId: string;
    createdAt: string;
    hash: ArchiveDigest;
    signal?: AbortSignal;
    progress?: (text: string) => void;
    wait?: ArchiveWait;
    /** Smaller volumes are useful to low-memory adapters/tests; never exceed 64 MiB. */
    volumeBytes?: number;
  },
) {
  const api = createArchiveApi(rawApi, {
    signal: options.signal,
    progress: options.progress,
    wait: options.wait,
  });
  const { signal, hash } = options;
  const volumeLimit = Math.max(
    1,
    Math.min(options.volumeBytes ?? MAX_VOLUME_BYTES, MAX_VOLUME_BYTES),
  );
  const start = await inventory(api, options.mailboxId, signal);
  const manifest: c.PortableManifest = {
    format: c.MAILBOX_EXPORT_FORMAT,
    exportId: options.exportId,
    createdAt: options.createdAt,
    mailbox: start.mailbox,
    totalCount: start.totalCount,
    complete: true,
    inventory: start.entries,
    volumes: [],
    messages: [],
  };
  let messageIndex = 0,
    tasks: FileTask[] = [],
    finished = false,
    locked = false,
    failed = false;
  async function prepareMessage(entry: c.ExportInventoryEntry) {
    const args = { params: { id: entry.id }, query: { fingerprint: entry.fingerprint }, signal };
    const metadata = await api.call(c.describeExportMessage, args);
    ensureActive(signal);
    if (
      metadata.fingerprint !== entry.fingerprint ||
      metadata.message.id !== entry.id ||
      metadata.message.mailboxId !== options.mailboxId
    )
      failChanged();
    const paths = {
      ...entry,
      emlPath: `messages/${token(entry.id)}.eml`,
      metadataPath: `metadata/${token(entry.id)}.json`,
      attachmentPaths: metadata.attachments.map((file) => ({
        id: file.id,
        path: `attachments/${token(entry.id)}/${token(file.id)}.bin`,
      })),
    };
    // Descriptor whitespace must not consume the paired restore metadata budget.
    const metaBytes = text.encode(JSON.stringify(metadata));
    tasks.push(
      {
        path: paths.metadataPath,
        size: metaBytes.length,
        sha256: await hash(metaBytes),
        read: async () => metaBytes,
      },
      {
        path: paths.emlPath,
        size: metadata.eml.size,
        sha256: metadata.eml.sha256,
        read: () => api.call(c.downloadExportMessage, args),
      },
      ...metadata.attachments.map((file, index) => ({
        path: paths.attachmentPaths[index]!.path,
        size: file.size,
        sha256: file.sha256,
        read: () =>
          api.call(c.downloadExportAttachment, {
            ...args,
            params: { id: entry.id, attachmentId: file.id },
          }),
      })),
    );
    manifest.messages.push(paths);
  }
  return {
    totalCount: start.totalCount,
    async nextVolume(): Promise<ExportVolume | null> {
      if (failed)
        throw new Error(
          "This export failed. Start a fresh export; no complete manifest can be produced.",
        );
      if (locked) throw new Error("Save the current volume before preparing another.");
      if (finished) return null;
      locked = true;
      try {
        const files: ZipFile[] = [],
          descriptions: { path: string; size: number; sha256: string }[] = [];
        let bytes = 0;
        for (;;) {
          ensureActive(signal);
          if (!tasks.length && messageIndex < start.entries.length) {
            options.progress?.(`Preparing message ${messageIndex + 1} of ${start.totalCount}…`);
            await prepareMessage(start.entries[messageIndex++]!);
          }
          const task = tasks[0];
          if (!task) {
            finished = true;
            break;
          }
          if (files.length && (bytes + task.size > volumeLimit || files.length >= MAX_VOLUME_FILES))
            break;
          const body = await task.read();
          ensureActive(signal);
          if (body.length !== task.size || (await hash(body)) !== task.sha256)
            throw new Error(
              "Downloaded export content failed its integrity check. No complete manifest was produced.",
            );
          files.push({ path: task.path, bytes: body });
          descriptions.push({ path: task.path, size: task.size, sha256: task.sha256 });
          bytes += body.length;
          tasks.shift();
        }
        if (!files.length) return null;
        const index = manifest.volumes.length + 1;
        const volumeIndex = text.encode(
          JSON.stringify(
            {
              format: c.MAILBOX_EXPORT_FORMAT,
              exportId: options.exportId,
              index,
              complete: false,
              requires: "manifest.json",
              files: descriptions,
            },
            null,
            2,
          ),
        );
        files.push({ path: "volume.json", bytes: volumeIndex });
        descriptions.push({
          path: "volume.json",
          size: volumeIndex.length,
          sha256: await hash(volumeIndex),
        });
        const body = storedZip(files),
          filename = `mailbox-${options.exportId}-${String(index).padStart(4, "0")}.zip`;
        manifest.volumes.push({
          index,
          filename,
          size: body.length,
          sha256: await hash(body),
          files: descriptions,
        });
        ensureActive(signal);
        return { filename, bytes: body, index, finalVolume: finished };
      } catch (error) {
        failed = true;
        tasks = [];
        throw error;
      } finally {
        locked = false;
      }
    },
    async finalManifest() {
      if (failed)
        throw new Error(
          "This export failed. Start a fresh export; no complete manifest can be produced.",
        );
      if (!finished || tasks.length || messageIndex !== start.entries.length || locked)
        throw new Error("Download every export volume before requesting its final manifest.");
      ensureActive(signal);
      options.progress?.("Verifying the complete mailbox inventory again…");
      const end = await inventory(api, options.mailboxId, signal);
      ensureActive(signal);
      if (JSON.stringify(start) !== JSON.stringify(end)) failChanged();
      if (manifest.messages.length !== start.totalCount) failChanged();
      return c.portableManifestSchema.parse(manifest);
    },
  };
}
