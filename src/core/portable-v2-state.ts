/** Shared writer/reader semantic verifier. At most one message and one bounded
 * metadata object are live. Whole-archive uniqueness and lookups live on disk. */
import { ApiError } from "./api/client.ts";
import { ArchiveSha256, archiveSha256 } from "./archive-hash.ts";
import { encodeArchiveJson } from "./archive-json.ts";
import type { ArchiveStore } from "./archive-store.ts";
import {
  archiveV2Record,
  archiveV2Id,
  archiveV2Hash,
  PORTABLE_V2_LIMITS,
  type ArchiveV2Record,
  type ArchiveV2Descriptor,
  type ArchiveV2Role,
  type ArchiveV2WireDescriptor,
  type ArchiveV2WireEvidence,
  type ArchiveV2AttachmentIndex,
} from "./contracts/mail-archive-v2.ts";
import {
  decodeV2Descriptor,
  decodeV2Evidence,
  decodeV2AttachmentIndex,
  decodeV2AttachmentMetadata,
  descriptorFromParts,
  archiveV2PreviewTime,
} from "./portable-v2-metadata.ts";
const encoder = new TextEncoder();
function invalid(): never {
  throw new ApiError(
    422,
    "invalid_portable_archive",
    "Portable archive data, order or accounting is inconsistent.",
  );
}
export const ARCHIVE_V2_INVENTORY_START = archiveSha256(
  encoder.encode("senlo-portable-inventory-v2"),
);
export function archiveV2InventoryNext(previous: string, id: string, fingerprint: string): string {
  if (
    !archiveV2Hash.safeParse(previous).success ||
    !archiveV2Id.safeParse(id).success ||
    !archiveV2Hash.safeParse(fingerprint).success
  )
    invalid();
  const bytes = encodeArchiveJson({ id, fingerprint }, PORTABLE_V2_LIMITS.indexRecordBytes),
    prefix = new Uint8Array(4),
    prior = Uint8Array.from(previous.match(/../g)!, (byte) => Number.parseInt(byte, 16));
  new DataView(prefix.buffer).setUint32(0, bytes.byteLength);
  const hash = new ArchiveSha256();
  try {
    hash.update(prior);
    hash.update(prefix);
    hash.update(bytes);
    return hash.digest();
  } finally {
    hash.destroy();
  }
}
export class ArchiveV2InventoryHash {
  private value = ARCHIVE_V2_INVENTORY_START;
  private closed = false;
  add(id: string, fingerprint: string) {
    if (this.closed) invalid();
    this.value = archiveV2InventoryNext(this.value, id, fingerprint);
  }
  digest() {
    if (this.closed) invalid();
    this.closed = true;
    return this.value;
  }
  destroy() {
    this.closed = true;
    this.value = "";
  }
}

interface CurrentObject {
  role: ArchiveV2Role;
  id: string | null;
  size: number;
  sha256: string;
  read: number;
  hash: ArchiveSha256;
  body?: Uint8Array;
}
interface CurrentMessage {
  ordinal: number;
  id: string;
  fingerprint: string;
  wire?: ArchiveV2WireDescriptor;
  files?: ArchiveV2AttachmentIndex;
  evidence?: ArchiveV2WireEvidence;
  metadata: ArchiveV2Descriptor["attachments"];
  next: ArchiveV2Role | "done";
  attachment: number;
  logicalBytes: number;
  object?: CurrentObject;
}
export interface ArchiveV2VerifiedMessage {
  ordinal: number;
  id: string;
  fingerprint: string;
  descriptor: ArchiveV2Descriptor;
  logicalBytes: number;
}
export class ArchiveV2State {
  private readonly inventory = new ArchiveV2InventoryHash();
  private message: CurrentMessage | undefined;
  private messages = 0;
  private logicalBytes = 0;
  private chunks = 0;
  private busy = false;
  private failed = false;
  private finished = false;
  constructor(
    private readonly options: {
      store: ArchiveStore;
      mailboxId: string;
      totalCount: number;
      onObject?: (object: {
        ordinal: number;
        role: ArchiveV2Role;
        id: string | null;
        size: number;
        sha256: string;
      }) => Promise<void>;
      onMessage?: (message: ArchiveV2VerifiedMessage) => Promise<void>;
    },
  ) {
    if (
      !archiveV2Id.safeParse(options.mailboxId).success ||
      !Number.isSafeInteger(options.totalCount) ||
      options.totalCount < 0 ||
      options.totalCount > PORTABLE_V2_LIMITS.messages
    )
      invalid();
  }
  async accept(input: ArchiveV2Record, bytes?: Uint8Array): Promise<void> {
    if (this.failed || this.finished || this.busy) {
      if (this.busy) this.destroy();
      invalid();
    }
    this.busy = true;
    try {
      const parsed = archiveV2Record.safeParse(input);
      if (!parsed.success) invalid();
      const record = parsed.data;
      encodeArchiveJson(record, PORTABLE_V2_LIMITS.indexRecordBytes);
      if (record.kind !== "chunk" && bytes !== undefined) invalid();
      if (record.kind === "message_start") {
        if (
          this.message ||
          record.ordinal !== this.messages ||
          this.messages >= this.options.totalCount
        )
          invalid();
        const key = `message-id/${archiveSha256(encoder.encode(record.id))}`;
        if (
          !(await this.options.store.insert(
            key,
            encodeArchiveJson({ id: record.id }, PORTABLE_V2_LIMITS.indexRecordBytes),
          ))
        )
          invalid();
        this.message = {
          ...record,
          next: "descriptor",
          attachment: 0,
          metadata: [],
          logicalBytes: 0,
        };
        return;
      }
      const message = this.message;
      if (!message) invalid();
      if (record.kind === "object_start") {
        if (message.object || record.role !== message.next) invalid();
        let expected: { size: number; sha256: string } | undefined;
        switch (record.role) {
          case "attachment-index":
            expected = message.wire?.attachmentIndex;
            break;
          case "evidence":
            expected = message.wire?.sourceEvidence ?? undefined;
            break;
          case "source-metadata":
            expected = message.evidence?.metadata;
            break;
          case "mime":
            expected = message.wire?.eml;
            break;
          case "attachment-metadata":
            expected = message.files?.[message.attachment]?.metadata;
            break;
          case "attachment":
            expected = message.files?.[message.attachment];
            break;
        }
        if (
          record.role !== "descriptor" &&
          (!expected || expected.size !== record.size || expected.sha256 !== record.sha256)
        )
          invalid();
        if (
          (record.role === "attachment" || record.role === "attachment-metadata") &&
          record.id !== message.files?.[message.attachment]?.id
        )
          invalid();
        this.logicalBytes += record.size;
        message.logicalBytes += record.size;
        if (
          !Number.isSafeInteger(this.logicalBytes) ||
          this.logicalBytes > PORTABLE_V2_LIMITS.logicalBytes
        )
          invalid();
        message.object = {
          ...record,
          read: 0,
          hash: new ArchiveSha256(),
          ...(!["mime", "attachment", "source-metadata"].includes(record.role)
            ? { body: new Uint8Array(record.size) }
            : {}),
        };
        return;
      }
      if (record.kind === "chunk") {
        const object = message.object;
        if (
          !object ||
          !(bytes instanceof Uint8Array) ||
          record.sequence !== this.chunks + 1 ||
          record.size !== bytes.byteLength ||
          record.size !== Math.min(PORTABLE_V2_LIMITS.chunkBytes, object.size - object.read) ||
          archiveSha256(bytes) !== record.sha256
        )
          invalid();
        this.chunks++;
        object.hash.update(bytes);
        object.body?.set(bytes, object.read);
        object.read += bytes.byteLength;
        return;
      }
      if (record.kind === "object_end") {
        const object = message.object;
        if (!object || object.read !== object.size || object.hash.digest() !== object.sha256)
          invalid();
        if (object.role === "descriptor") {
          const checked = decodeV2Descriptor(object.body!);
          if (
            checked.message.id !== message.id ||
            checked.message.mailboxId !== this.options.mailboxId ||
            checked.fingerprint !== message.fingerprint
          )
            invalid();
          message.wire = checked;
          message.next = "attachment-index";
        } else if (object.role === "attachment-index") {
          message.files = decodeV2AttachmentIndex(object.body!);
          if (message.files.length !== message.wire!.attachmentIndex.count) invalid();
          message.next = message.wire!.sourceEvidence ? "evidence" : "mime";
        } else if (object.role === "evidence") {
          const checked = decodeV2Evidence(object.body!);
          if (
            checked.sha256 !== message.wire!.eml.sha256 ||
            checked.size !== message.wire!.eml.size
          )
            invalid();
          message.evidence = checked;
          message.next = "source-metadata";
        } else if (object.role === "source-metadata") message.next = "mime";
        else if (object.role === "mime")
          message.next = message.files!.length ? "attachment-metadata" : "done";
        else if (object.role === "attachment-metadata") {
          const file = decodeV2AttachmentMetadata(object.body!),
            expected = message.files![message.attachment]!;
          if (
            file.id !== expected.id ||
            file.size !== expected.size ||
            file.sha256 !== expected.sha256
          )
            invalid();
          message.metadata.push(file);
          message.next = "attachment";
        } else {
          message.attachment++;
          message.next =
            message.attachment === message.files!.length ? "done" : "attachment-metadata";
        }
        await this.options.onObject?.({
          ordinal: message.ordinal,
          role: object.role,
          id: object.id,
          size: object.size,
          sha256: object.sha256,
        });
        message.object = undefined;
        return;
      }
      if (message.object || message.next !== "done" || !message.wire || !message.files) invalid();
      const descriptor = descriptorFromParts(message.wire, message.files, message.metadata);
      archiveV2PreviewTime(descriptor.message.receivedAt);
      this.inventory.add(message.id, message.fingerprint);
      await this.options.onMessage?.({
        ordinal: message.ordinal,
        id: message.id,
        fingerprint: message.fingerprint,
        descriptor,
        logicalBytes: message.logicalBytes,
      });
      this.messages++;
      this.message = undefined;
    } catch (error) {
      this.failed = true;
      this.message?.object?.hash.destroy();
      this.message = undefined;
      this.inventory.destroy();
      throw error;
    } finally {
      this.busy = false;
    }
  }
  finish() {
    if (
      this.failed ||
      this.finished ||
      this.busy ||
      this.message ||
      this.messages !== this.options.totalCount
    ) {
      this.destroy();
      invalid();
    }
    this.finished = true;
    return {
      totalCount: this.messages,
      logicalBytes: this.logicalBytes,
      chunks: this.chunks,
      inventorySha256: this.inventory.digest(),
    };
  }
  destroy() {
    this.failed = true;
    this.message?.object?.hash.destroy();
    this.message = undefined;
    this.inventory.destroy();
  }
}
