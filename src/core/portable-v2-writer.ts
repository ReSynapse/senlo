/** Low-level v2 writer. The source adapter must enumerate a fixed reviewed
 * inventory and recheck that same inventory before a final root is published. */
import { archiveSha256 } from "./archive-hash.ts";
import { encodeArchiveJson } from "./archive-json.ts";
import type { ArchiveStoreFactory } from "./archive-store.ts";
import { ArchiveV2State } from "./portable-v2-state.ts";
import { storedZip, type ZipFile } from "./portable-mail-export.ts";
import {
  archiveV2Root,
  archiveV2Record,
  archiveV2ChunkPath,
  archiveV2VolumeFilename,
  PORTABLE_V2_LIMITS,
  PORTABLE_V2_FORMAT,
  PORTABLE_V2_ZERO_HASH,
  PORTABLE_V2_INVENTORY_ALGORITHM,
  PORTABLE_V2_METADATA_ENCODING,
  type ArchiveV2Root,
  type ArchiveV2Role,
  type ArchiveV2Record,
} from "./contracts/mail-archive-v2.ts";
export interface ArchiveV2ByteSource {
  role: ArchiveV2Role;
  id: string | null;
  size: number;
  sha256: string;
  read(start: number, end: number): Promise<Uint8Array>;
}
export interface ArchiveV2SourceMessage {
  id: string;
  fingerprint: string;
  objects: AsyncIterable<ArchiveV2ByteSource>;
}
export interface ArchiveV2WrittenVolume {
  filename: string;
  index: number;
  bytes: Uint8Array;
  finalVolume: boolean;
}
interface Emission {
  record: ArchiveV2Record;
  bytes?: Uint8Array;
}
const encoder = new TextEncoder();
function cancelled(): never {
  throw Object.assign(
    new Error("Archive operation cancelled; earlier volumes require a complete final manifest."),
    { name: "AbortError" },
  );
}
function invalid(): never {
  throw new Error("Archive source or volume bounds are invalid; no final manifest was produced.");
}
export async function createArchiveV2Writer(options: {
  exportId: string;
  createdAt: string;
  mailbox: ArchiveV2Root["mailbox"];
  totalCount: number;
  messages: AsyncIterable<ArchiveV2SourceMessage>;
  store: ArchiveStoreFactory;
  verifyInventory: (inventory: { totalCount: number; inventorySha256: string }) => Promise<void>;
  signal?: AbortSignal;
  volumeBytes?: number;
}) {
  // Validate identity and bounds before acquiring private storage or source bytes.
  const identity = {
    format: PORTABLE_V2_FORMAT,
    exportId: archiveV2Root.shape.exportId.parse(options.exportId),
    createdAt: archiveV2Root.shape.createdAt.parse(options.createdAt),
    mailbox: archiveV2Root.shape.mailbox.parse(options.mailbox),
  };
  const totalCount = archiveV2Root.shape.totalCount.parse(options.totalCount),
    preferred = options.volumeBytes ?? PORTABLE_V2_LIMITS.volumeBytes;
  if (
    !Number.isSafeInteger(preferred) ||
    preferred < 1 ||
    preferred > PORTABLE_V2_LIMITS.volumeBytes
  )
    invalid();
  let failed = false,
    disposed = false,
    locked = false,
    finished = false,
    volumeCount = 0,
    previous = PORTABLE_V2_ZERO_HASH,
    root: ArchiveV2Root | undefined;
  function active() {
    if (options.signal?.aborted) cancelled();
    if (disposed || failed) throw new Error("This archive export is closed. Start a fresh export.");
  }
  active();
  const store = await options.store(options.signal),
    state = new ArchiveV2State({ store, mailboxId: identity.mailbox.id, totalCount });
  try {
    active();
  } catch (error) {
    await store.dispose();
    throw error;
  }
  async function* records(): AsyncGenerator<Emission> {
    let ordinal = 0,
      sequence = 0;
    for await (const message of options.messages) {
      active();
      yield {
        record: {
          kind: "message_start",
          ordinal,
          id: message.id,
          fingerprint: message.fingerprint,
        },
      };
      for await (const object of message.objects) {
        const declared = archiveV2Record.parse({
          kind: "object_start",
          role: object.role,
          id: object.id,
          size: object.size,
          sha256: object.sha256,
        });
        if (declared.kind !== "object_start") invalid();
        yield { record: declared };
        for (let offset = 0; offset < declared.size; offset += PORTABLE_V2_LIMITS.chunkBytes) {
          active();
          const end = Math.min(offset + PORTABLE_V2_LIMITS.chunkBytes, declared.size),
            read = await object.read(offset, end);
          active();
          if (!(read instanceof Uint8Array) || read.byteLength !== end - offset) invalid();
          // Source adapters may reuse a read buffer on their next call.
          const bytes = new Uint8Array(read);
          yield {
            record: {
              kind: "chunk",
              sequence: ++sequence,
              size: bytes.byteLength,
              sha256: archiveSha256(bytes),
            },
            bytes,
          };
        }
        yield { record: { kind: "object_end" } };
      }
      yield { record: { kind: "message_end" } };
      ordinal++;
    }
  }
  const iterator = records();
  let pending: Emission | undefined;
  let disposing: Promise<void> | undefined;
  async function dispose() {
    if (disposing) return disposing;
    disposed = true;
    root = undefined;
    pending = undefined;
    state.destroy();
    disposing = (async () => {
      const results = await Promise.allSettled([iterator.return(undefined), store.dispose()]);
      const refused = results.find((result) => result.status === "rejected");
      if (refused?.status === "rejected") throw refused.reason;
    })();
    return disposing;
  }
  return {
    async nextVolume(): Promise<ArchiveV2WrittenVolume | null> {
      active();
      if (locked) throw new Error("Save the current archive volume before preparing another.");
      if (finished) return null;
      locked = true;
      try {
        const records: ArchiveV2Record[] = [],
          files: ZipFile[] = [];
        let recordBytes = 0,
          contentBytes = 0,
          packagingBytes = 0,
          directoryBytes = 46 + encoder.encode("volume.json").length;
        const index = volumeCount + 1;
        if (index > PORTABLE_V2_LIMITS.volumes) invalid();
        const header = {
          format: PORTABLE_V2_FORMAT,
          exportId: identity.exportId,
          index,
          previousSha256: previous,
          records: [],
        };
        const headerBytes = encodeArchiveJson(header, PORTABLE_V2_LIMITS.indexBytes).length;
        for (;;) {
          active();
          if (!pending) {
            const next = await iterator.next();
            active();
            if (next.done) {
              finished = true;
              break;
            }
            pending = next.value;
          }
          const record = pending.record,
            encoded = encodeArchiveJson(record, PORTABLE_V2_LIMITS.indexRecordBytes),
            path = record.kind === "chunk" ? archiveV2ChunkPath(record.sequence) : null;
          const nextIndexBytes = headerBytes + recordBytes + encoded.length + records.length;
          const nextPackaging = packagingBytes + (path ? 76 + 2 * encoder.encode(path).length : 0),
            nextContent = contentBytes + (pending.bytes?.length ?? 0);
          const zipBytes =
            nextContent +
            nextPackaging +
            nextIndexBytes +
            76 +
            2 * encoder.encode("volume.json").length +
            22;
          const nextDirectory = directoryBytes + (path ? 46 + encoder.encode(path).length : 0);
          const exceeds =
            records.length === PORTABLE_V2_LIMITS.volumeRecords ||
            nextIndexBytes > PORTABLE_V2_LIMITS.indexBytes ||
            (path && files.length + 2 > PORTABLE_V2_LIMITS.zipFiles) ||
            nextDirectory > PORTABLE_V2_LIMITS.zipDirectoryBytes ||
            zipBytes > PORTABLE_V2_LIMITS.volumeBytes ||
            (records.length > 0 && zipBytes > preferred);
          if (exceeds) {
            if (!records.length) invalid();
            break;
          }
          await state.accept(record, pending.bytes);
          active();
          records.push(record);
          recordBytes += encoded.length;
          if (path) files.push({ path, bytes: pending.bytes! });
          contentBytes = nextContent;
          packagingBytes = nextPackaging;
          directoryBytes = nextDirectory;
          pending = undefined;
        }
        if (!records.length) return null;
        const indexBytes = encodeArchiveJson({ ...header, records }, PORTABLE_V2_LIMITS.indexBytes);
        files.push({ path: "volume.json", bytes: indexBytes });
        const bytes = storedZip(files);
        if (bytes.length > PORTABLE_V2_LIMITS.volumeBytes) invalid();
        volumeCount = index;
        previous = archiveSha256(bytes);
        active();
        return {
          filename: archiveV2VolumeFilename(identity.exportId, index),
          index,
          bytes,
          finalVolume: finished,
        };
      } catch (error) {
        failed = true;
        await dispose();
        throw error;
      } finally {
        locked = false;
      }
    },
    async finalManifest(): Promise<{ root: ArchiveV2Root; bytes: Uint8Array }> {
      active();
      if (root)
        return {
          root: archiveV2Root.parse(root),
          bytes: encodeArchiveJson(root, PORTABLE_V2_LIMITS.rootBytes),
        };
      if (locked || !finished || pending)
        throw new Error("Save every volume before requesting the final archive manifest.");
      locked = true;
      try {
        const summary = state.finish();
        await options.verifyInventory({
          totalCount: summary.totalCount,
          inventorySha256: summary.inventorySha256,
        });
        active();
        const checked = archiveV2Root.parse({
          ...identity,
          complete: true,
          inventoryAlgorithm: PORTABLE_V2_INVENTORY_ALGORITHM,
          metadataEncoding: PORTABLE_V2_METADATA_ENCODING,
          totalCount: summary.totalCount,
          logicalBytes: summary.logicalBytes,
          volumeCount,
          lastVolumeSha256: previous,
          inventorySha256: summary.inventorySha256,
        });
        const bytes = encodeArchiveJson(checked, PORTABLE_V2_LIMITS.rootBytes);
        await store.dispose();
        active();
        root = checked;
        return { root: archiveV2Root.parse(checked), bytes };
      } catch (error) {
        failed = true;
        await dispose();
        throw error;
      } finally {
        locked = false;
      }
    },
    dispose,
  };
}
