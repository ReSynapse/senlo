/** Whole-archive v2 preflight. Only one <=20 MiB owned ZIP snapshot and one
 * bounded message are live; locators/previews/uniqueness are persisted on disk.
 * No import or provider port exists here. A plan is returned only after the
 * complete root/chain/inventory is verified. */
import { z } from "zod";
import { ApiError } from "./api/client.ts";
import type { ArchiveFile } from "./mail-archive.ts";
import type { ArchiveStoreFactory } from "./archive-store.ts";
import { ArchiveSha256, archiveSha256 } from "./archive-hash.ts";
import { encodeArchiveJson, decodeArchiveJson } from "./archive-json.ts";
import { ArchiveV2State } from "./portable-v2-state.ts";
import { readPortableZipDirectory, readPortableZipFile } from "./portable-mail-import.ts";
import {
  archiveV2Root,
  archiveV2Index,
  archiveV2Descriptor,
  archiveV2VolumeFilename,
  archiveV2ChunkPath,
  archiveV2Id,
  archiveV2Role,
  archiveV2Hash,
  archiveV2ObjectBound,
  archiveV2RoleHasId,
  PORTABLE_V2_LIMITS,
  PORTABLE_V2_ZERO_HASH,
  type ArchiveV2Role,
  type ArchiveV2Root,
} from "./contracts/mail-archive-v2.ts";
export interface ArchiveV2Files {
  /** Enumerate exactly the selected archive's flat file names, without getAll. */
  filenames(): AsyncIterable<string>;
  get(filename: string): Promise<ArchiveFile | null>;
}
import {
  decodeV2Descriptor,
  decodeV2Evidence,
  decodeV2AttachmentIndex,
  decodeV2AttachmentMetadata,
  descriptorFromParts,
  evidenceFromParts,
  archiveV2PreviewTime,
} from "./portable-v2-metadata.ts";
const count = z.number().int().nonnegative().safe();
const locatorSchema = z
  .object({
    sequence: count.positive(),
    volume: count.positive().max(PORTABLE_V2_LIMITS.volumes),
    offset: count.max(PORTABLE_V2_LIMITS.volumeBytes),
    size: count.positive().max(PORTABLE_V2_LIMITS.chunkBytes),
    crc: count.max(0xffffffff),
    sha256: archiveV2Hash,
  })
  .strict();
const objectSchema = z
  .object({
    role: archiveV2Role,
    id: archiveV2Id.nullable(),
    size: count.max(PORTABLE_V2_LIMITS.objectBytes),
    sha256: archiveV2Hash,
    chunks: z
      .array(locatorSchema)
      .max(PORTABLE_V2_LIMITS.objectBytes / PORTABLE_V2_LIMITS.chunkBytes),
  })
  .strict();
type StoredObject = z.output<typeof objectSchema>;
export const archiveV2Preview = z
  .object({
    ordinal: count.max(PORTABLE_V2_LIMITS.messages - 1),
    id: archiveV2Id,
    fingerprint: archiveV2Hash,
    sourceKey: archiveV2Hash,
    subject: z.string().max(200),
    subjectShortened: z.boolean(),
    folder: archiveV2Descriptor.shape.message.shape.folder,
    originFolder: archiveV2Descriptor.shape.message.shape.originFolder,
    receivedAt: z.iso.datetime(),
    receivedAtNormalized: z.boolean(),
    unread: z.boolean(),
    starred: z.boolean(),
    size: count.max(PORTABLE_V2_LIMITS.objectBytes),
    attachments: count.max(PORTABLE_V2_LIMITS.attachments),
    hasSourceEvidence: z.boolean(),
    logicalBytes: count.max(PORTABLE_V2_LIMITS.logicalBytes),
  })
  .strict();
function invalid(): never {
  throw new ApiError(
    422,
    "invalid_portable_archive",
    "The portable archive is missing, changed, corrupt or inconsistent.",
  );
}
function active(signal?: AbortSignal) {
  if (signal?.aborted)
    throw Object.assign(new Error("Archive operation cancelled."), { name: "AbortError" });
}
function ordinalKey(ordinal: number) {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= PORTABLE_V2_LIMITS.messages)
    invalid();
  return String(ordinal).padStart(16, "0");
}
function objectKey(ordinal: number, role: ArchiveV2Role, id: string | null) {
  return `object/${ordinalKey(ordinal)}/${role}${archiveV2RoleHasId(role) ? "/" + archiveSha256(new TextEncoder().encode(archiveV2Id.parse(id))) : ""}`;
}
async function read(file: ArchiveFile, start: number, end: number, signal?: AbortSignal) {
  active(signal);
  if (
    !Number.isSafeInteger(file.size) ||
    file.size < 0 ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end > file.size
  )
    invalid();
  const bytes = await file.read(start, end);
  active(signal);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== end - start) invalid();
  return bytes;
}
async function selectedFile(source: ArchiveV2Files, name: string, maximum: number) {
  const file = await source.get(name);
  if (
    !file ||
    file.path !== name ||
    !Number.isSafeInteger(file.size) ||
    file.size < 0 ||
    file.size > maximum
  )
    invalid();
  return file;
}
async function snapshot(file: ArchiveFile, signal?: AbortSignal) {
  // Hash precisely the owned bytes later parsed, not one source version's hash
  // followed by another version's headers/content. Lazy reads recheck chunk SHA.
  const bytes = new Uint8Array(file.size),
    hash = new ArchiveSha256();
  try {
    for (let offset = 0; offset < file.size; offset += PORTABLE_V2_LIMITS.chunkBytes) {
      const part = await read(
        file,
        offset,
        Math.min(file.size, offset + PORTABLE_V2_LIMITS.chunkBytes),
        signal,
      );
      bytes.set(part, offset);
      hash.update(part);
    }
    return {
      sha256: hash.digest(),
      file: {
        path: file.path,
        size: file.size,
        lastModified: file.lastModified,
        async read(start: number, end: number) {
          return bytes.subarray(start, end);
        },
      } satisfies ArchiveFile,
    };
  } finally {
    hash.destroy();
  }
}
export async function parseArchiveV2(
  source: ArchiveV2Files,
  options: {
    store: ArchiveStoreFactory;
    signal?: AbortSignal;
    progress?: (messages: number, volumes: number) => void;
  },
) {
  const { signal } = options;
  active(signal);
  const rootFile = await selectedFile(source, "manifest.json", PORTABLE_V2_LIMITS.rootBytes),
    checked = archiveV2Root.safeParse(
      decodeArchiveJson(
        await read(rootFile, 0, rootFile.size, signal),
        PORTABLE_V2_LIMITS.rootBytes,
      ),
    );
  if (!checked.success) invalid();
  const root = checked.data;
  const store = await options.store(signal);
  let closed = false,
    disposing: Promise<void> | undefined;
  function current() {
    active(signal);
    if (closed) throw new Error("The archive preview is closed. Select the source files again.");
  }
  async function dispose() {
    if (disposing) return disposing;
    closed = true;
    disposing = store.dispose();
    return disposing;
  }
  let object: StoredObject | undefined,
    messages = 0,
    volumeIndex = 0;
  const state = new ArchiveV2State({
    store,
    mailboxId: root.mailbox.id,
    totalCount: root.totalCount,
    onObject: async (value) => {
      if (
        !object ||
        object.role !== value.role ||
        object.id !== value.id ||
        object.size !== value.size ||
        object.sha256 !== value.sha256
      )
        invalid();
      if (
        !(await store.insert(
          objectKey(value.ordinal, value.role, value.id),
          encodeArchiveJson(object, PORTABLE_V2_LIMITS.indexRecordBytes),
        ))
      )
        invalid();
      object = undefined;
    },
    onMessage: async (value) => {
      const saved = value.descriptor.message,
        preview = archiveV2Preview.parse({
          ordinal: value.ordinal,
          id: value.id,
          fingerprint: value.fingerprint,
          sourceKey: archiveSha256(
            encodeArchiveJson(
              { exportId: root.exportId, id: value.id, fingerprint: value.fingerprint },
              PORTABLE_V2_LIMITS.indexRecordBytes,
            ),
          ),
          subject: saved.subject.slice(0, 200),
          subjectShortened: saved.subject.length > 200,
          folder: saved.folder,
          originFolder: saved.originFolder,
          receivedAt: archiveV2PreviewTime(saved.receivedAt),
          receivedAtNormalized: archiveV2PreviewTime(saved.receivedAt) !== saved.receivedAt,
          unread: saved.unread,
          starred: saved.starred,
          size: value.descriptor.eml.size,
          attachments: value.descriptor.attachments.length,
          hasSourceEvidence: value.descriptor.sourceEvidence !== null,
          logicalBytes: value.logicalBytes,
        });
      if (
        !(await store.insert(
          `entry/${ordinalKey(value.ordinal)}`,
          encodeArchiveJson(preview, PORTABLE_V2_LIMITS.indexRecordBytes),
        ))
      )
        invalid();
      messages++;
    },
  });
  try {
    let selected = 0;
    const prefix = `mailbox-${root.exportId}-`;
    for await (const name of source.filenames()) {
      current();
      let key: string;
      if (name === "manifest.json") key = "selected/root";
      else {
        if (typeof name !== "string" || !name.startsWith(prefix) || !name.endsWith(".zip"))
          invalid();
        const digits = name.slice(prefix.length, -4),
          index = Number(digits);
        if (
          !/^[0-9]{8}$/.test(digits) ||
          index < 1 ||
          index > root.volumeCount ||
          archiveV2VolumeFilename(root.exportId, index) !== name
        )
          invalid();
        key = `selected/${digits}`;
      }
      if (!(await store.insert(key, new Uint8Array())) || ++selected > root.volumeCount + 1)
        invalid();
    }
    if (selected !== root.volumeCount + 1) invalid();
    let previous = PORTABLE_V2_ZERO_HASH;
    for (volumeIndex = 1; volumeIndex <= root.volumeCount; volumeIndex++) {
      current();
      const name = archiveV2VolumeFilename(root.exportId, volumeIndex),
        captured = await snapshot(
          await selectedFile(source, name, PORTABLE_V2_LIMITS.volumeBytes),
          signal,
        ),
        entries = await readPortableZipDirectory(captured.file, signal, {
          volumeBytes: PORTABLE_V2_LIMITS.volumeBytes,
          directoryBytes: PORTABLE_V2_LIMITS.zipDirectoryBytes,
          files: PORTABLE_V2_LIMITS.zipFiles,
          entryBytes: PORTABLE_V2_LIMITS.chunkBytes,
        });
      const indexFile = entries.get("volume.json");
      if (!indexFile || indexFile.size > PORTABLE_V2_LIMITS.indexBytes) invalid();
      // The owned volume's root-linked SHA binds this index; CRC still
      // validates the ZIP framing. Hash the exact immutable snapshot slice.
      const indexBody = await read(
          captured.file,
          indexFile.offset,
          indexFile.offset + indexFile.size,
          signal,
        ),
        indexBytes = await readPortableZipFile(
          indexFile,
          { size: indexFile.size, sha256: archiveSha256(indexBody) },
          async (bytes) => archiveSha256(bytes),
          signal,
        ),
        index = archiveV2Index.safeParse(
          decodeArchiveJson(indexBytes, PORTABLE_V2_LIMITS.indexBytes),
        );
      if (
        !index.success ||
        index.data.exportId !== root.exportId ||
        index.data.index !== volumeIndex ||
        index.data.previousSha256 !== previous
      )
        invalid();
      let used = 1;
      for (const record of index.data.records) {
        current();
        let bytes: Uint8Array | undefined;
        if (record.kind === "object_start")
          object = {
            role: record.role,
            id: record.id,
            size: record.size,
            sha256: record.sha256,
            chunks: [],
          };
        if (record.kind === "chunk") {
          const entry = entries.get(archiveV2ChunkPath(record.sequence));
          if (!entry || !object) invalid();
          bytes = await readPortableZipFile(
            entry,
            { size: record.size, sha256: record.sha256 },
            async (body) => archiveSha256(body),
            signal,
          );
          object.chunks.push({
            sequence: record.sequence,
            volume: volumeIndex,
            offset: entry.offset,
            size: entry.size,
            crc: entry.crc,
            sha256: record.sha256,
          });
          used++;
        }
        await state.accept(record, bytes);
      }
      if (used !== entries.size) invalid();
      previous = captured.sha256;
      options.progress?.(messages, volumeIndex);
    }
    const complete = state.finish();
    if (
      previous !== root.lastVolumeSha256 ||
      complete.totalCount !== root.totalCount ||
      complete.logicalBytes !== root.logicalBytes ||
      complete.inventorySha256 !== root.inventorySha256 ||
      messages !== root.totalCount
    )
      invalid();
    current();
  } catch (error) {
    state.destroy();
    await dispose();
    throw error;
  }
  async function objectRecord(ordinal: number, role: ArchiveV2Role, id: string | null) {
    current();
    if (ordinal >= root.totalCount || archiveV2RoleHasId(role) !== (id !== null)) invalid();
    const bytes = await store.get(objectKey(ordinal, role, id));
    current();
    if (!bytes) invalid();
    const result = objectSchema.safeParse(
      decodeArchiveJson(bytes, PORTABLE_V2_LIMITS.indexRecordBytes),
    );
    if (
      !result.success ||
      result.data.role !== role ||
      result.data.id !== id ||
      result.data.size > archiveV2ObjectBound(role)
    )
      invalid();
    return result.data;
  }
  async function* objectBytes(ordinal: number, role: ArchiveV2Role, id: string | null = null) {
    const object = await objectRecord(ordinal, role, id),
      hash = new ArchiveSha256();
    let readBytes = 0;
    try {
      for (const part of object.chunks) {
        current();
        const file = await selectedFile(
            source,
            archiveV2VolumeFilename(root.exportId, part.volume),
            PORTABLE_V2_LIMITS.volumeBytes,
          ),
          bytes = await readPortableZipFile(
            {
              path: archiveV2ChunkPath(part.sequence),
              size: part.size,
              offset: part.offset,
              crc: part.crc,
              archive: file,
            },
            { size: part.size, sha256: part.sha256 },
            async (bytes) => archiveSha256(bytes),
            signal,
          );
        current();
        readBytes += bytes.length;
        if (readBytes > object.size) invalid();
        hash.update(bytes);
        yield new Uint8Array(bytes);
      }
      current();
      if (readBytes !== object.size || hash.digest() !== object.sha256) invalid();
    } finally {
      hash.destroy();
    }
  }
  async function metadata(ordinal: number, role: ArchiveV2Role, id: string | null = null) {
    const object = await objectRecord(ordinal, role, id),
      body = new Uint8Array(object.size);
    let offset = 0;
    for await (const bytes of objectBytes(ordinal, role, id)) {
      body.set(bytes, offset);
      offset += bytes.length;
    }
    current();
    return body;
  }
  return {
    get root(): ArchiveV2Root {
      current();
      return archiveV2Root.parse(root);
    },
    async page(after?: string, limit = 50) {
      current();
      const page = await store.page({ prefix: "entry/", after, limit });
      current();
      return {
        entries: page.records.map((record) =>
          archiveV2Preview.parse(
            decodeArchiveJson(record.bytes, PORTABLE_V2_LIMITS.indexRecordBytes),
          ),
        ),
        nextCursor: page.nextCursor,
      };
    },
    async descriptor(ordinal: number) {
      const wire = decodeV2Descriptor(await metadata(ordinal, "descriptor")),
        files = decodeV2AttachmentIndex(await metadata(ordinal, "attachment-index"));
      const rows = [];
      for (const file of files)
        rows.push(
          decodeV2AttachmentMetadata(await metadata(ordinal, "attachment-metadata", file.id)),
        );
      current();
      return descriptorFromParts(wire, files, rows);
    },
    async object(ordinal: number, role: ArchiveV2Role, id: string | null = null) {
      const object = await objectRecord(ordinal, role, id);
      return {
        role: object.role,
        id: object.id,
        size: object.size,
        sha256: object.sha256,
        chunks: object.chunks.map((part) => ({ size: part.size, sha256: part.sha256 })),
      };
    },
    async evidence(ordinal: number) {
      const descriptor = decodeV2Descriptor(await metadata(ordinal, "descriptor"));
      if (descriptor.sourceEvidence === null) return null;
      const evidence = decodeV2Evidence(await metadata(ordinal, "evidence"));
      const result = evidenceFromParts(evidence, await metadata(ordinal, "source-metadata"));
      current();
      return result;
    },
    objectBytes,
    dispose,
  };
}
