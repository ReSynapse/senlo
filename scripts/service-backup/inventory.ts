import { createHash } from "node:crypto";
import { isRecoveryGuardTableName } from "./catalog-contract.ts";
import {
  canonicalJson,
  digest,
  LIMITS,
  TABLE_COUNT,
  jsonRecordSchema,
  type ExclusiveLease,
  type ObjectMetadata,
  type PlaintextFrame,
  type SourceInventory,
  type SourcePort,
  type TrustedCatalog,
} from "./format.ts";
import { encodeFrame } from "./codec.ts";
import { releaseTransientMemory } from "./resource.ts";

type Reader = Pick<SourcePort, "rows" | "objects" | "objectBytes">;
const invalid = (): never => {
  throw new Error("backup_inventory_invalid");
};
function chain(previous: string, item: unknown): string {
  const bytes = Buffer.from(canonicalJson(item));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  return digest(Buffer.concat([Buffer.from(previous, "hex"), size, bytes]));
}
export function restorableMetadata(metadata: ObjectMetadata) {
  return {
    key: metadata.key,
    size: metadata.size,
    http: metadata.http,
    custom: metadata.custom,
    storageClass: metadata.storageClass,
  };
}

/** One table hash and one object hash at a time; no row/object index retained. */
export class InventoryVerifier {
  private tableIndex = 0;
  private tableOpen = false;
  private tableRows = 0;
  private tableHash = createHash("sha256");
  private lastRowid: bigint | undefined;
  private currentObject: ObjectMetadata | undefined;
  private objectHash = createHash("sha256");
  private objectSize = 0;
  private objectChunks = 0;
  private shortChunk = false;
  private lastKey: Buffer | undefined;
  private rows = 0;
  private objects = 0;
  private logicalBytes = 0;
  private sha256 = digest(Buffer.from("senlo-service-inventory-v1"));
  private sourceEvidenceSha256 = digest(Buffer.from("senlo-service-source-evidence-v1"));
  private finished = false;
  constructor(private readonly catalog: TrustedCatalog) {}
  private charge(bytes: number) {
    this.logicalBytes += bytes;
    if (this.logicalBytes > LIMITS.totalLogicalBytes) invalid();
  }
  accept(frame: PlaintextFrame, encoded?: Uint8Array): void {
    if (this.finished) invalid();
    if (frame.tag === 2) {
      if (
        !this.currentObject ||
        !frame.bytes.length ||
        this.shortChunk ||
        frame.bytes.length > LIMITS.objectChunkBytes
      )
        invalid();
      this.objectSize += frame.bytes.length;
      if (this.objectSize > this.currentObject!.size) invalid();
      this.shortChunk = frame.bytes.length < LIMITS.objectChunkBytes;
      this.objectChunks++;
      this.objectHash.update(frame.bytes);
      this.charge(frame.bytes.length);
      return;
    }
    if (frame.tag !== 1) invalid();
    // Supplied bytes are already canonical (decoder/capture); direct verifier
    // calls must still enforce every JSON frame's original encoding bound.
    const bytes = encoded ?? encodeFrame(frame);
    const record = jsonRecordSchema.parse(frame.record);
    const expectedTable = this.catalog.insertOrder[this.tableIndex];
    if (record.kind === "table_start") {
      if (this.tableOpen || this.currentObject || record.table !== expectedTable) invalid();
      this.tableOpen = true;
      this.tableRows = 0;
      this.lastRowid = undefined;
      this.tableHash = createHash("sha256");
    } else if (record.kind === "row") {
      const table = this.catalog.tables.find((entry) => entry.name === expectedTable);
      const rowid = BigInt(record.rowid);
      if (
        !this.tableOpen ||
        isRecoveryGuardTableName(record.table) ||
        record.table !== expectedTable ||
        record.ordinal !== this.tableRows ||
        !table ||
        record.cells.length !== table.columns.length ||
        (this.lastRowid !== undefined && rowid <= this.lastRowid) ||
        bytes.length > LIMITS.encodedRowBytes
      )
        invalid();
      this.lastRowid = rowid;
      this.tableRows++;
      if (++this.rows > LIMITS.totalRows) invalid();
      this.tableHash.update(bytes);
      this.charge(bytes.length);
    } else if (record.kind === "table_end") {
      if (
        !this.tableOpen ||
        record.table !== expectedTable ||
        record.rows !== this.tableRows ||
        record.rowSha256 !== this.tableHash.digest("hex")
      )
        invalid();
      const item = {
        kind: "table",
        table: record.table,
        rows: record.rows,
        rowSha256: record.rowSha256,
      };
      this.sha256 = chain(this.sha256, item);
      this.sourceEvidenceSha256 = chain(this.sourceEvidenceSha256, item);
      this.tableOpen = false;
      this.tableIndex++;
    } else if (record.kind === "object_start") {
      const key = Buffer.from(record.metadata.key, "utf8");
      if (
        this.tableOpen ||
        this.tableIndex !== this.catalog.insertOrder.length ||
        this.currentObject ||
        record.ordinal !== this.objects ||
        this.objects >= LIMITS.totalObjects ||
        (this.lastKey && Buffer.compare(key, this.lastKey) <= 0)
      )
        invalid();
      this.lastKey = key;
      this.currentObject = record.metadata;
      this.objectHash = createHash("sha256");
      this.objectSize = 0;
      this.objectChunks = 0;
      this.shortChunk = false;
      this.charge(Buffer.byteLength(canonicalJson(restorableMetadata(record.metadata))));
    } else {
      if (
        !this.currentObject ||
        record.ordinal !== this.objects ||
        record.size !== this.objectSize ||
        record.size !== this.currentObject.size ||
        record.chunks !== this.objectChunks ||
        record.sha256 !== this.objectHash.digest("hex")
      )
        invalid();
      this.sha256 = chain(this.sha256, {
        kind: "object",
        metadata: restorableMetadata(this.currentObject!),
        sha256: record.sha256,
      });
      this.sourceEvidenceSha256 = chain(this.sourceEvidenceSha256, {
        kind: "object",
        metadata: this.currentObject,
        sha256: record.sha256,
      });
      this.objects++;
      this.currentObject = undefined;
    }
  }
  finish(): SourceInventory {
    if (
      this.finished ||
      this.tableOpen ||
      this.currentObject ||
      this.tableIndex !== this.catalog.insertOrder.length
    )
      invalid();
    this.finished = true;
    return {
      tables: TABLE_COUNT,
      rows: this.rows,
      objects: this.objects,
      logicalBytes: this.logicalBytes,
      sha256: this.sha256,
      sourceEvidenceSha256: this.sourceEvidenceSha256,
    };
  }
}

export async function scanInventory(
  reader: Reader,
  catalog: TrustedCatalog,
  options: {
    signal?: AbortSignal;
    lease?: ExclusiveLease;
    onFrame?: (frame: PlaintextFrame, encoded: Uint8Array) => Promise<void>;
  } = {},
): Promise<SourceInventory> {
  const verifier = new InventoryVerifier(catalog);
  let transientBytes = 0;
  const emit = async (frame: PlaintextFrame, encoded?: Uint8Array) => {
    options.signal?.throwIfAborted();
    await options.lease?.assertHeld();
    // Binary verification hashes the actual bytes; framing them again is only
    // necessary when a capture callback consumes a fresh encoded frame.
    const bytes = encoded ?? (options.onFrame ? encodeFrame(frame) : undefined);
    verifier.accept(frame, bytes);
    if (options.onFrame) await options.onFrame(frame, bytes!);
    transientBytes += frame.tag === 2 ? frame.bytes.length : (bytes?.length ?? 0);
    if (transientBytes >= 4 * LIMITS.objectChunkBytes) {
      transientBytes = 0;
      await releaseTransientMemory();
    }
  };
  for (const name of catalog.insertOrder) {
    const table = catalog.tables.find((candidate) => candidate.name === name)!;
    await emit({ tag: 1, record: { kind: "table_start", table: name } });
    const hash = createHash("sha256");
    let rows = 0;
    for await (const row of reader.rows(table, {
      rows: LIMITS.sourcePageRows,
      encodedBytes: LIMITS.sourcePageBytes,
      oversizedSingleRowBytes: LIMITS.encodedRowBytes,
    })) {
      const frame: PlaintextFrame = { tag: 1, record: row };
      const encoded = encodeFrame(frame);
      hash.update(encoded);
      await emit(frame, encoded);
      rows++;
    }
    await emit({
      tag: 1,
      record: { kind: "table_end", table: name, rows, rowSha256: hash.digest("hex") },
    });
  }
  let ordinal = 0;
  for await (const metadata of reader.objects()) {
    await emit({ tag: 1, record: { kind: "object_start", ordinal, metadata } });
    const hash = createHash("sha256");
    let size = 0,
      chunks = 0;
    for await (const bytes of reader.objectBytes(metadata, LIMITS.objectChunkBytes)) {
      hash.update(bytes);
      size += bytes.length;
      chunks++;
      await emit({ tag: 2, bytes });
    }
    await emit({
      tag: 1,
      record: { kind: "object_end", ordinal, size, chunks, sha256: hash.digest("hex") },
    });
    ordinal++;
  }
  options.signal?.throwIfAborted();
  await options.lease?.assertHeld();
  return verifier.finish();
}
