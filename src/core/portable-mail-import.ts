import { ApiError } from "./api/client.ts";
import {
  portableManifestSchema,
  exportMessageSchema,
  type PortableManifest,
} from "./contracts/mail-export.ts";
import {
  MAX_IMPORT_MESSAGE_BYTES,
  MAX_IMPORT_METADATA_BYTES,
  importEntryInput,
} from "./contracts/mail-transfer.ts";
import type { ArchiveDigest, ArchiveFile, ArchivePlan } from "./mail-archive.ts";

const text = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
// A generated volume can cross its target by one message plus ZIP/index overhead.
const MAX_VOLUME = 100 * 1024 * 1024;
const MAX_MANIFEST = 32 * 1024 * 1024;
const MAX_DIRECTORY = 16 * 1024 * 1024;
const MAX_FILES = 10001;
function fail(message: string): never {
  throw new ApiError(422, "invalid_portable_archive", message);
}
function active(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Archive operation cancelled."), { name: "AbortError" });
}
function safePath(value: string) {
  if (
    !value ||
    value.length > 2000 ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes(":")
  )
    fail("The archive contains an unsafe file path.");
  if (
    // oxlint-disable-next-line no-control-regex -- reject untrusted archive path controls.
    /[\x00-\x1f\x7f]/.test(value) ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  )
    fail("The archive contains an unsafe file path.");
  return value;
}
function json(bytes: Uint8Array) {
  try {
    return JSON.parse(decoder.decode(bytes)) as unknown;
  } catch {
    return fail("Archive metadata is not readable UTF-8 JSON.");
  }
}
async function read(file: ArchiveFile, start: number, end: number, signal?: AbortSignal) {
  active(signal);
  if (
    !Number.isSafeInteger(file.size) ||
    file.size < 0 ||
    start < 0 ||
    end < start ||
    end > file.size
  )
    fail("Archive file sizes or offsets are invalid.");
  const bytes = await file.read(start, end);
  active(signal);
  if (bytes.length !== end - start) fail("An archive file was truncated or changed while reading.");
  return bytes;
}
function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
export interface StoredFile {
  path: string;
  size: number;
  crc: number;
  offset: number;
  archive: ArchiveFile;
}
function view(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Only the exact stored ZIP layout emitted by our exporter is accepted.
 * No decompression, data descriptors, ZIP64, links, gaps or overlapping records.
 */
export interface PortableZipBounds {
  volumeBytes: number;
  directoryBytes: number;
  files: number;
  entryBytes: number;
}
async function directory(
  archive: ArchiveFile,
  signal?: AbortSignal,
  bounds: PortableZipBounds = {
    volumeBytes: MAX_VOLUME,
    directoryBytes: MAX_DIRECTORY,
    files: MAX_FILES,
    entryBytes: MAX_IMPORT_MESSAGE_BYTES,
  },
) {
  if (archive.size < 22 || archive.size > bounds.volumeBytes)
    fail("A ZIP volume exceeds the supported bounded size or is truncated.");
  const tail = view(await read(archive, archive.size - 22, archive.size, signal));
  if (
    tail.getUint32(0, true) !== 0x06054b50 ||
    tail.getUint16(4, true) !== 0 ||
    tail.getUint16(6, true) !== 0 ||
    tail.getUint16(20, true) !== 0
  )
    fail("ZIP volume has an unsupported footer or multiple disks.");
  const count = tail.getUint16(10, true),
    size = tail.getUint32(12, true),
    offset = tail.getUint32(16, true);
  if (
    count !== tail.getUint16(8, true) ||
    count > bounds.files ||
    size > bounds.directoryBytes ||
    offset + size !== archive.size - 22
  )
    fail("ZIP directory accounting is invalid or exceeds the supported bound.");
  const bytes = await read(archive, offset, offset + size, signal),
    table = view(bytes);
  const entries = new Map<string, StoredFile>();
  let position = 0,
    expectedLocal = 0;
  for (let index = 0; index < count; index++) {
    active(signal);
    if (position + 46 > size || table.getUint32(position, true) !== 0x02014b50)
      fail("ZIP central directory is truncated or invalid.");
    const row = position,
      nameSize = table.getUint16(row + 28, true),
      extra = table.getUint16(row + 30, true),
      comment = table.getUint16(row + 32, true);
    if (
      table.getUint16(row + 4, true) !== 20 ||
      table.getUint16(row + 6, true) !== 20 ||
      table.getUint16(row + 8, true) !== 0x800 ||
      table.getUint16(row + 10, true) !== 0 ||
      extra ||
      comment ||
      table.getUint16(row + 34, true) ||
      table.getUint16(row + 36, true) ||
      table.getUint32(row + 38, true)
    )
      fail("ZIP contains unsupported compression, encryption, attributes or extra records.");
    const compressed = table.getUint32(row + 20, true),
      length = table.getUint32(row + 24, true),
      localOffset = table.getUint32(row + 42, true),
      crc = table.getUint32(row + 16, true);
    if (
      !nameSize ||
      position + 46 + nameSize > size ||
      compressed !== length ||
      length > bounds.entryBytes ||
      localOffset !== expectedLocal
    )
      fail("ZIP entry sizes or local positions are invalid.");
    let name: string;
    try {
      name = safePath(decoder.decode(bytes.subarray(row + 46, row + 46 + nameSize)));
    } catch (error) {
      if (error instanceof ApiError) throw error;
      return fail("ZIP file names are not valid UTF-8.");
    }
    if (entries.has(name)) fail("A ZIP volume contains duplicate file paths.");
    if (localOffset + 30 + nameSize + length > offset)
      fail("ZIP local content overlaps the directory.");
    const local = await read(archive, localOffset, localOffset + 30 + nameSize, signal),
      head = view(local);
    if (
      head.getUint32(0, true) !== 0x04034b50 ||
      head.getUint16(4, true) !== 20 ||
      head.getUint16(6, true) !== 0x800 ||
      head.getUint16(8, true) !== 0 ||
      head.getUint16(26, true) !== nameSize ||
      head.getUint16(28, true) !== 0 ||
      head.getUint32(14, true) !== crc ||
      head.getUint32(18, true) !== length ||
      head.getUint32(22, true) !== length ||
      head.getUint16(10, true) !== table.getUint16(row + 12, true) ||
      head.getUint16(12, true) !== table.getUint16(row + 14, true)
    )
      fail("ZIP local and central headers disagree.");
    if (!local.subarray(30).every((byte, at) => byte === bytes[row + 46 + at]))
      fail("ZIP local and central file names disagree.");
    entries.set(name, {
      path: name,
      size: length,
      crc,
      offset: localOffset + local.length,
      archive,
    });
    expectedLocal = localOffset + local.length + length;
    position += 46 + nameSize;
  }
  if (position !== size || expectedLocal !== offset)
    fail("ZIP contains unaccounted entries or bytes.");
  return entries;
}
async function verifyFile(
  entry: StoredFile,
  expected: { size: number; sha256: string },
  hash: ArchiveDigest,
  signal?: AbortSignal,
) {
  if (entry.size !== expected.size) fail("An archive file size disagrees with its manifest.");
  const bytes = await read(entry.archive, entry.offset, entry.offset + entry.size, signal);
  if (crc32(bytes) !== entry.crc || (await hash(bytes)) !== expected.sha256)
    fail("An archive file failed its CRC or SHA-256 integrity check.");
  active(signal);
  return bytes;
}
function unique<T>(values: T[], key: (value: T) => string, label: string) {
  const map = new Map<string, T>();
  for (const value of values) {
    const id = key(value);
    if (map.has(id)) fail(`The archive contains duplicate ${label}.`);
    map.set(id, value);
  }
  return map;
}
function manifestChecks(manifest: PortableManifest) {
  if (
    manifest.totalCount !== manifest.inventory.length ||
    manifest.totalCount !== manifest.messages.length
  )
    fail("The final manifest does not account for every message.");
  const inventory = unique(manifest.inventory, (entry) => entry.id, "inventory IDs");
  unique(manifest.messages, (entry) => entry.id, "message IDs");
  unique(manifest.volumes, (entry) => String(entry.index), "volume indexes");
  unique(manifest.volumes, (entry) => safePath(entry.filename), "volume filenames");
  for (const [at, volume] of manifest.volumes.entries()) {
    if (
      volume.index !== at + 1 ||
      volume.filename.includes("/") ||
      !volume.filename.endsWith(".zip") ||
      volume.files.length > MAX_FILES ||
      volume.size > MAX_VOLUME
    )
      fail("The manifest's ZIP volume sequence or bounds are invalid.");
  }
  for (const message of manifest.messages) {
    if (inventory.get(message.id)?.fingerprint !== message.fingerprint)
      fail("Message fingerprints disagree with the final inventory.");
  }
}

/** Validate one selected complete export, retaining only metadata and file offsets.
 * Bodies are re-read and reverified lazily when an import uploads a message.
 */
export async function parsePortableArchive(
  selected: readonly ArchiveFile[],
  hash: ArchiveDigest,
  signal?: AbortSignal,
): Promise<ArchivePlan> {
  active(signal);
  const selectedFiles = unique([...selected], (file) => safePath(file.path), "selected paths");
  const manifestFile = selectedFiles.get("manifest.json");
  if (!manifestFile || manifestFile.size > MAX_MANIFEST)
    fail(
      "Select the final manifest.json and every unchanged ZIP volume. The manifest must fit within 32 MiB.",
    );
  const parsed = portableManifestSchema.safeParse(
    json(await read(manifestFile, 0, manifestFile.size, signal)),
  );
  if (!parsed.success) fail("The final manifest is incomplete, unsupported or invalid.");
  const manifest = parsed.data;
  manifestChecks(manifest);
  if (selectedFiles.size !== manifest.volumes.length + 1)
    fail("Select exactly the final manifest and all its volumes, with no extra files.");
  const artifacts = new Map<string, { entry: StoredFile; sha256: string; size: number }>();
  for (const volume of manifest.volumes) {
    active(signal);
    const archive = selectedFiles.get(volume.filename);
    if (!archive || archive.size !== volume.size || archive.size > MAX_VOLUME)
      fail("A required ZIP volume is missing, truncated or exceeds the supported size.");
    // ArchiveDigest is one-shot. This allocation is one bounded volume, never the mailbox.
    if ((await hash(await read(archive, 0, archive.size, signal))) !== volume.sha256)
      fail("A ZIP volume failed its SHA-256 integrity check.");
    active(signal);
    const entries = await directory(archive, signal),
      definitions = unique(volume.files, (file) => safePath(file.path), "volume file definitions");
    if (entries.size !== definitions.size || !definitions.has("volume.json"))
      fail("The ZIP volume and its manifest have missing or extra entries.");
    let volumeIndex: unknown;
    for (const [name, definition] of definitions) {
      const entry = entries.get(name);
      if (!entry) fail("A manifest-declared file is missing from its ZIP volume.");
      const bytes = await verifyFile(entry, definition, hash, signal);
      if (name === "volume.json") volumeIndex = json(bytes);
      else {
        if (artifacts.has(name)) fail("A file path appears in more than one ZIP volume.");
        artifacts.set(name, { entry, sha256: definition.sha256, size: definition.size });
      }
    }
    const index = volumeIndex as {
      format?: unknown;
      exportId?: unknown;
      index?: unknown;
      complete?: unknown;
      requires?: unknown;
      files?: unknown;
    } | null;
    if (
      !index ||
      index.format !== manifest.format ||
      index.exportId !== manifest.exportId ||
      index.index !== volume.index ||
      index.complete !== false ||
      index.requires !== "manifest.json" ||
      !Array.isArray(index.files)
    )
      fail("A ZIP volume belongs to another export or has an invalid index.");
    const declared = new Map<string, { size: number; sha256: string }>();
    for (const value of index.files) {
      const file = value as { path?: unknown; size?: unknown; sha256?: unknown } | null;
      if (
        !file ||
        typeof file.path !== "string" ||
        typeof file.size !== "number" ||
        typeof file.sha256 !== "string" ||
        file.path === "volume.json" ||
        declared.has(file.path)
      )
        fail("A ZIP volume index contains invalid or duplicate file definitions.");
      const definition = definitions.get(safePath(file.path));
      if (!definition || file.sha256 !== definition.sha256 || file.size !== definition.size)
        fail("A ZIP volume index disagrees with the final manifest.");
      declared.set(file.path, { size: file.size, sha256: file.sha256 });
    }
    if (declared.size !== definitions.size - 1) fail("A ZIP volume index omits exported files.");
  }
  const used = new Set<string>(),
    entries: ArchivePlan["entries"] = [];
  function take(path: string) {
    const name = safePath(path),
      file = artifacts.get(name);
    if (!file || used.has(name)) fail("A message references a missing or reused archive file.");
    used.add(name);
    return file;
  }
  for (const message of manifest.messages) {
    active(signal);
    const metadata = take(message.metadataPath);
    if (metadata.size > MAX_IMPORT_METADATA_BYTES)
      fail(
        "A message descriptor exceeds the 256 KiB import metadata limit. Keep the original archive for review.",
      );
    const descriptorResult = exportMessageSchema.safeParse(
      json(await verifyFile(metadata.entry, metadata, hash, signal)),
    );
    if (!descriptorResult.success) fail("An exported message descriptor is invalid.");
    const descriptor = descriptorResult.data;
    if (
      descriptor.message.id !== message.id ||
      descriptor.message.mailboxId !== manifest.mailbox.id ||
      descriptor.fingerprint !== message.fingerprint
    )
      fail("Message identity or fingerprint disagrees with the final manifest.");
    if (
      descriptor.category?.id !== descriptor.message.categoryId &&
      (descriptor.category || descriptor.message.categoryId)
    )
      fail("A message's category identity is inconsistent.");
    const eml = take(message.emlPath);
    if (
      eml.size > MAX_IMPORT_MESSAGE_BYTES ||
      eml.size !== descriptor.eml.size ||
      eml.sha256 !== descriptor.eml.sha256
    )
      fail("A message's MIME content disagrees with its descriptor or exceeds 32 MiB.");
    if (
      descriptor.eml.kind === "original" &&
      (!descriptor.preservedOriginal ||
        descriptor.eml.sha256 !== descriptor.preservedOriginal.sha256 ||
        descriptor.eml.size !== descriptor.preservedOriginal.size)
    )
      fail("The preserved original disagrees with its MIME descriptor.");
    const attachmentPaths = unique(
      message.attachmentPaths,
      (file) => file.id,
      "message attachment IDs",
    );
    unique(descriptor.attachments, (file) => file.id, "descriptor attachment IDs");
    if (attachmentPaths.size !== descriptor.attachments.length)
      fail("The message descriptor does not account for every attachment.");
    const files: NonNullable<ArchivePlan["entries"][number]["files"]> = [];
    for (const file of descriptor.attachments) {
      const location = attachmentPaths.get(file.id);
      if (!location) fail("An attachment is missing from the message's path list.");
      const artifact = take(location.path);
      if (artifact.size !== file.size || artifact.sha256 !== file.sha256)
        fail("An attachment disagrees with its message descriptor.");
      files.push({ id: file.id, read: () => verifyFile(artifact.entry, artifact, hash, signal) });
    }
    const wrapper = JSON.stringify({ format: "senlo-portable-message-v1", descriptor });
    if (text.encode(wrapper).length > MAX_IMPORT_METADATA_BYTES)
      fail("A message's restore metadata exceeds 256 KiB. Keep the original archive for review.");
    const input = importEntryInput.parse({
      sourceKey: await hash(
        text.encode(
          JSON.stringify({
            exportId: manifest.exportId,
            id: message.id,
            fingerprint: message.fingerprint,
          }),
        ),
      ),
      filename: message.emlPath,
      sha256: eml.sha256,
      size: eml.size,
      metadata: wrapper,
      folder: descriptor.message.folder,
      originFolder: descriptor.message.originFolder,
      receivedAt: descriptor.message.receivedAt,
      unread: descriptor.message.unread,
      starred: descriptor.message.starred,
      labels: descriptor.preservedOriginal?.labels ?? [],
    });
    entries.push({
      input,
      issue: null,
      notes: [],
      files,
      read: () => verifyFile(eml.entry, eml, hash, signal),
    });
  }
  if (used.size !== artifacts.size)
    fail("The archive contains files unaccounted for by its message descriptors.");
  active(signal);
  return {
    source: "portable",
    entries,
    metadata: JSON.stringify({
      format: "senlo-portable-import-v1",
      exportId: manifest.exportId,
      createdAt: manifest.createdAt,
      mailbox: manifest.mailbox,
      totalCount: manifest.totalCount,
    }),
    warnings: [
      "Previously restored copies keep their current mailbox state. Active delivery is restored as an unscheduled draft; restoration does not send mail.",
    ],
    unrecognizedFiles: [],
  };
}

// The exact same stored-ZIP validation serves both archive versions; v2 supplies
// smaller bounds and an owned snapshot so parsing cannot race source mutation.
export { directory as readPortableZipDirectory, verifyFile as readPortableZipFile };
