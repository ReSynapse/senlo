/**
 * Node-only whole-service recovery protocol, separate from portable mailbox archives.
 * Local offline adapters only; no hosted storage adapter or activation.
 */
import { createHash, hkdfSync } from "node:crypto";
import { z } from "zod";
import { TABLES } from "./catalog-contract.ts";
import type { BuildIdentity, TrustedCatalog, TrustedTable, TableName } from "./catalog-contract.ts";
export { TABLES, TABLE_ORDER } from "./catalog-contract.ts";
export type { BuildIdentity, TrustedCatalog, TrustedTable, TableName } from "./catalog-contract.ts";

const MiB = 1024 ** 2;
export const LIMITS = Object.freeze({
  encodedRowBytes: 16 * MiB,
  dataPartPlaintextBytes: 16 * MiB + 64 * 1024,
  objectChunkBytes: MiB,
  objectBytes: 64 * MiB,
  objectMetadataBytes: 64 * 1024,
  headerBytes: 4096,
  manifestPlaintextBytes: 64 * 1024,
  totalRows: 100_000,
  totalObjects: 100_000,
  totalLogicalBytes: 8 * 1024 ** 3,
  dataParts: 100_000,
  sourcePageRows: 128,
  sourcePageBytes: MiB,
  restoreBatchRows: 128,
  restoreBatchBytes: MiB,
  reportExamples: 20,
  trustedMigrationFiles: 256,
  sqlColumnsPerTable: 99, // explicit rowid consumes binding 100
  sqlBindingsPerStatement: 100,
  sqlStatementUtf8Bytes: 100 * 1024,
  objectKeyUtf8Bytes: 1024,
  hkdfSaltBytes: 32,
  backupKeyBytes: 32,
  nonceBytes: 12,
  gcmTagBytes: 16,
});

/** Measured-test policy, never a claim that every mailbox or D1/R2 size is supported.
 * CPU time bounds the measured operation process; wall time only detects a hang,
 * because host load stretches it without changing the operation (ADR 0131). */
export const RESOURCE_POLICY = Object.freeze({
  targetPeakRssBytes: 256 * MiB,
  operationCpuMilliseconds: 180_000,
  hangGuardMilliseconds: 900_000,
});
export const TABLE_COUNT = TABLES.length;
export const BINDING = "MAIL_FILES" as const;
export const ZERO_SHA256 = "0".repeat(64);
export const MAGIC = Buffer.from("SENLOBK1", "ascii");
export const DATA_FILE = /^parts\/[0-9]{16}\.sbk$/;
export const COMPLETE_FILE = "complete.sbk";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const uuid = z.uuid().transform((value) => value.toLowerCase());
const count = z.number().int().nonnegative().safe();
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const base64 = z.string().refine((value) => {
  if (
    value.length > LIMITS.encodedRowBytes ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
  )
    return false;
  // Syntax and length above leave only the unused padding bits to check.
  // Avoid allocating a decoded buffer and another multi-MiB base64 string.
  if (value.endsWith("==")) return (base64Alphabet.indexOf(value.at(-3)!) & 15) === 0;
  if (value.endsWith("=")) return (base64Alphabet.indexOf(value.at(-2)!) & 3) === 0;
  return true;
}, "Noncanonical or oversized base64");
const int64 = z.string().refine((value) => {
  // Bound before BigInt conversion, including attacker supplied strings.
  if (value.length > 20 || !/^(?:0|-?[1-9][0-9]*)$/.test(value)) return false;
  const n = BigInt(value);
  return n >= -(2n ** 63n) && n < 2n ** 63n;
});
const utf8 = z.string().refine((value) => value.isWellFormed(), "Invalid Unicode");

/**
 * All cells are raw SQLite values, never Drizzle dates/booleans/JSON mappings.
 * Text is SQLite's UTF-8 byte sequence (including escapes/opaque JSON), not parsed JSON.
 * Integers retain signed 64-bit precision. REAL is exact little-endian IEEE754 bits;
 * the adapter must reject NaN (SQLite normalizes NaN to NULL), but preserve +/-Infinity.
 * Restore TEXT with CAST(boundBlob AS TEXT); identifiers only come from TrustedCatalog.
 */
export const sqlCellSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("null") }).strict(),
  z.object({ type: z.literal("integer"), decimal: int64 }).strict(),
  z
    .object({
      type: z.literal("real"),
      ieee754le: z
        .string()
        .refine(
          (value) =>
            /^[0-9a-f]{16}$/.test(value) &&
            !Number.isNaN(Buffer.from(value, "hex").readDoubleLE(0)),
        ),
    })
    .strict(),
  z.object({ type: z.literal("text"), bytesBase64: base64 }).strict(),
  z.object({ type: z.literal("blob"), bytesBase64: base64 }).strict(),
]);
export type SqlCell = z.infer<typeof sqlCellSchema>;
export const rowRecordSchema = z
  .object({
    kind: z.literal("row"),
    table: z.enum(TABLES),
    ordinal: count.max(LIMITS.totalRows - 1),
    rowid: int64,
    cells: z.array(sqlCellSchema).max(LIMITS.sqlColumnsPerTable),
  })
  .strict();
export type RowRecord = z.infer<typeof rowRecordSchema>;

/** Exact canonical frame size after rowRecordSchema validation. Base64 cell
 * payloads are ASCII without JSON escapes; count them without serializing a
 * potentially multi-MiB value merely to enforce the existing byte bound. */
export function encodedRowBytes(row: RowRecord): number {
  let bytes = 5 + Buffer.byteLength(canonicalJson({ ...row, cells: [] }));
  for (const cell of row.cells) {
    bytes +=
      cell.type === "text" || cell.type === "blob"
        ? Buffer.byteLength(canonicalJson({ type: cell.type, bytesBase64: "" })) +
          cell.bytesBase64.length
        : Buffer.byteLength(canonicalJson(cell));
  }
  return bytes + Math.max(0, row.cells.length - 1);
}

export const objectMetadataSchema = z
  .object({
    key: utf8.refine((key) => Buffer.byteLength(key, "utf8") <= LIMITS.objectKeyUtf8Bytes),
    size: count.max(LIMITS.objectBytes),
    http: z
      .object({
        contentType: utf8.optional(),
        contentLanguage: utf8.optional(),
        contentDisposition: utf8.optional(),
        contentEncoding: utf8.optional(),
        cacheControl: utf8.optional(),
        cacheExpiry: z.iso.datetime().optional(),
      })
      .strict(),
    custom: z.record(utf8, utf8),
    // Empty means no explicit class: Miniflare's unset value, or hosted Standard
    // (the default the app never overrides, ADR 0167). Never infer another class.
    storageClass: z.enum(["", "Standard", "InfrequentAccess"]),
    // Preserved evidence only: a target cannot choose R2 upload time, version or ETag.
    source: z.object({ etag: utf8, version: utf8, uploaded: z.iso.datetime() }).strict(),
  })
  .strict();
export type ObjectMetadata = z.infer<typeof objectMetadataSchema>;

export const jsonRecordSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("table_start"), table: z.enum(TABLES) }).strict(),
  rowRecordSchema,
  z
    .object({
      kind: z.literal("table_end"),
      table: z.enum(TABLES),
      rows: count.max(LIMITS.totalRows),
      rowSha256: sha256,
    })
    .strict(),
  z
    .object({
      kind: z.literal("object_start"),
      ordinal: count.max(LIMITS.totalObjects - 1),
      metadata: objectMetadataSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("object_end"),
      ordinal: count.max(LIMITS.totalObjects - 1),
      size: count.max(LIMITS.objectBytes),
      chunks: count.max(LIMITS.objectBytes / LIMITS.objectChunkBytes),
      sha256,
    })
    .strict(),
]);
export type JsonRecord = z.infer<typeof jsonRecordSchema>;

/**
 * Plaintext is frames: tag:u8 || length:u32BE || body:length.
 * Tag 1 = canonical JSON of JsonRecord; tag 2 = raw object bytes, <=1MiB.
 * A frame never crosses part boundaries. Oversize row may occupy a part alone.
 * Order: all catalog tables (TABLE_ORDER, rowid strictly increasing, ordinal from 0),
 * then every bucket object (raw UTF-8 key bytes strictly increasing).
 * Start/end required even for empty tables/objects. Object chunks are contiguous,
 * sequential and exactly 1MiB except its last; active object may span data parts.
 * Table hash = SHA256(concatenated complete row frames); object hash = raw bytes.
 * Empty digests are SHA256(empty bytes). Unknown tags/extra fields are unsupported.
 */
export type PlaintextFrame = { tag: 1; record: JsonRecord } | { tag: 2; bytes: Uint8Array };

export const identitySchema = z
  .object({
    gitCommit: z.string().regex(/^[0-9a-f]{40}$/),
    gitTree: z.string().regex(/^[0-9a-f]{40}$/),
    workerBundleSha256: sha256,
    lockfileSha256: sha256,
    schemaSnapshotSha256: sha256,
    sqliteSchemaSha256: sha256,
    migrationFilesSha256: sha256,
    // Digest of a reviewed nonsecret configuration projection, not raw env or credentials.
    nonsecretConfigSha256: sha256,
  })
  .strict();

export const inventorySchema = z
  .object({
    tables: z.literal(TABLE_COUNT),
    rows: count.max(LIMITS.totalRows),
    objects: count.max(LIMITS.totalObjects),
    logicalBytes: count.max(LIMITS.totalLogicalBytes),
    sha256,
  })
  .strict();
export type Inventory = z.infer<typeof inventorySchema>;
export const assetAuditSchema = z
  .object({
    requiredReferences: count.max(LIMITS.totalRows),
    optionalReferences: count.max(LIMITS.totalRows),
    missingOptionalReferences: count.max(LIMITS.totalRows),
  })
  .strict()
  .refine((value) => value.missingOptionalReferences <= value.optionalReferences);
export type AssetAudit = z.infer<typeof assetAuditSchema>;
/**
 * Inventory rolling SHA chain starts with SHA256(UTF8("senlo-service-inventory-v1")).
 * For each canonical item, Hnext = SHA256(HpreviousRaw32 || u32BE(jsonBytes) || json).
 * Items: {kind:"table",table,rows,rowSha256} in TABLE_ORDER, then
 * {kind:"object",metadata:RESTORABLE_METADATA,sha256} in UTF-8 key order.
 * RESTORABLE_METADATA excludes source (ETag/version/uploaded); a separate source
 * evidence chain INCLUDING source must also match across capture passes. It
 * starts with SHA256(UTF8("senlo-service-source-evidence-v1")); table items are
 * identical and object items retain the complete source metadata.
 * logicalBytes = complete encoded row frames + canonical RESTORABLE_METADATA bytes +
 * raw object bodies (no double charge for capture pass2 or preflight).
 */
export interface SourceInventory extends Inventory {
  readonly sourceEvidenceSha256: string;
}

export const partHeaderSchema = z
  .object({
    format: z.literal("senlo-service-backup-part-v1"),
    backupId: uuid,
    saltBase64: base64.refine(
      (value) => Buffer.from(value, "base64").length === LIMITS.hkdfSaltBytes,
    ),
    kind: z.enum(["data", "complete"]),
    sequence: count.max(Number.MAX_SAFE_INTEGER),
    previousSealedSha256: sha256,
    plaintextBytes: count.positive().max(LIMITS.dataPartPlaintextBytes),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.kind === "complete" &&
      (value.sequence !== 0 || value.plaintextBytes > LIMITS.manifestPlaintextBytes)
    )
      context.addIssue({ code: "custom", message: "Invalid final manifest framing" });
    if (value.kind === "data" && (value.sequence < 1 || value.sequence > LIMITS.dataParts))
      context.addIssue({ code: "custom", message: "Invalid data sequence" });
    if (value.kind === "data" && value.sequence === 1 && value.previousSealedSha256 !== ZERO_SHA256)
      context.addIssue({ code: "custom", message: "First data part must start the chain" });
  });
export type PartHeader = z.infer<typeof partHeaderSchema>;

const sourceInventorySchema = inventorySchema.extend({ sourceEvidenceSha256: sha256 });
export const manifestSchema = z
  .object({
    format: z.literal("senlo-service-backup-v1"),
    complete: z.literal(true),
    backupId: uuid,
    capturedAt: z.iso.datetime(),
    completedAt: z.iso.datetime(),
    identity: identitySchema,
    scope: z
      .object({
        applicationTables: z.literal(TABLE_COUNT),
        bucket: z.literal(BINDING),
        allObjectsIncludingUnreferenced: z.literal(true),
        allJournalStates: z.literal(true),
      })
      .strict(),
    frozenSource: z
      .object({
        kind: z.enum(["local-offline-exclusive", "hosted-read-only-bookmark"]),
        attestationSha256: sha256,
      })
      .strict(),
    firstPass: sourceInventorySchema,
    secondPass: sourceInventorySchema,
    requiredAssetAudit: assetAuditSchema,
    dataParts: count.positive().max(LIMITS.dataParts),
    lastSealedSha256: sha256,
    // No per-row/object/part index: traversal and hash chain account for every item.
  })
  .strict()
  .superRefine((value, context) => {
    if (canonicalJson(value.firstPass) !== canonicalJson(value.secondPass))
      context.addIssue({ code: "custom", message: "Source changed between capture passes" });
    if (
      value.requiredAssetAudit.requiredReferences + value.requiredAssetAudit.optionalReferences >
      value.firstPass.rows
    )
      context.addIssue({ code: "custom", message: "Asset reference counts exceed captured rows" });
  });
export type Manifest = z.infer<typeof manifestSchema>;

/** Exact envelope: MAGIC(8) || headerLength:u32BE || canonicalHeader || ciphertext || tag(16).
 * AAD = MAGIC || headerLength || canonicalHeader. Ciphertext length = plaintextBytes.
 * Sealed SHA = SHA256(the ENTIRE envelope), chained in the next header and final.
 * Key = HKDF-SHA256(provided independent 32-byte key, random 32-byte salt,
 * UTF8("senlo/service-backup/v1/aes-256-gcm/" + backupId), 32).
 * Nonce = 00000000 || sequence:u64BE; seq0 is final only, data 1..100000.
 * NEVER rewrite/reseal an existing sequence. Capture interruption => fresh ID+salt,
 * even if old files were deleted. Keys never come from app/runtime/auth bindings.
 * The encrypted manifest is published LAST by exclusive atomic publication+directory fsync.
 */
export function deriveBackupKey(
  providedKey: Uint8Array,
  salt: Uint8Array,
  backupId: string,
): Buffer {
  if (providedKey.byteLength !== LIMITS.backupKeyBytes || salt.byteLength !== LIMITS.hkdfSaltBytes)
    throw new Error("backup_key_or_salt_invalid");
  const id = uuid.parse(backupId);
  return Buffer.from(
    hkdfSync("sha256", providedKey, salt, `senlo/service-backup/v1/aes-256-gcm/${id}`, 32),
  );
}
export function partNonce(sequence: number): Buffer {
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error("backup_sequence_invalid");
  const nonce = Buffer.alloc(LIMITS.nonceBytes);
  nonce.writeBigUInt64BE(BigInt(sequence), 4);
  return nonce;
}
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    if (typeof value === "string" && !value.isWellFormed())
      throw new Error("backup_unicode_invalid");
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0))
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
    throw new Error("backup_json_invalid");
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${canonicalJson(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}
export function headerAad(value: PartHeader): Buffer {
  const header = Buffer.from(canonicalJson(partHeaderSchema.parse(value)), "utf8");
  if (header.length > LIMITS.headerBytes) throw new Error("backup_header_too_large");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  return Buffer.concat([MAGIC, length, header]);
}
export function dataFile(sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > LIMITS.dataParts)
    throw new Error("backup_sequence_invalid");
  return `parts/${String(sequence).padStart(16, "0")}.sbk`;
}
export function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
export function encodeJsonRecord(value: JsonRecord): Buffer {
  const record = jsonRecordSchema.parse(value);
  if (record.kind === "row") return encodeValidatedRowRecord(record);
  const body = canonicalJson(record),
    size = Buffer.byteLength(body) + 5;
  if (size > LIMITS.objectMetadataBytes) throw new Error("backup_record_too_large");
  const frame = Buffer.alloc(size);
  frame[0] = 1;
  frame.writeUInt32BE(size - 5, 1);
  frame.write(body, 5, "utf8");
  return frame;
}

/** Internal fast path: the caller must first validate with rowRecordSchema.
 * Emit exactly canonicalJson(row), writing validated ASCII base64 directly so
 * near-D1-limit rows do not require several full-size temporary JSON strings. */
export function encodeValidatedRowRecord(row: RowRecord): Buffer {
  const size = encodedRowBytes(row);
  if (size > LIMITS.encodedRowBytes) throw new Error("backup_record_too_large");
  const frame = Buffer.alloc(size);
  frame[0] = 1;
  frame.writeUInt32BE(size - 5, 1);
  let offset = 5;
  const write = (value: string) => {
    offset += frame.write(value, offset, "utf8");
  };
  write('{"cells":[');
  row.cells.forEach((cell, index) => {
    if (index) write(",");
    if (cell.type === "text" || cell.type === "blob") {
      write('{"bytesBase64":"');
      write(cell.bytesBase64);
      write('","type":' + JSON.stringify(cell.type) + "}");
    } else write(canonicalJson(cell));
  });
  write("],");
  write(
    canonicalJson({
      kind: row.kind,
      ordinal: row.ordinal,
      rowid: row.rowid,
      table: row.table,
    }).slice(1),
  );
  if (offset !== size) throw new Error("backup_row_encoding_length");
  return frame;
}

export interface LocalFrozenSourceAttestation {
  readonly kind: "local-offline-exclusive";
  readonly sourceId: string;
  readonly localOnly: true;
  readonly allWritersStopped: true;
  readonly ingressStopped: true;
  readonly backgroundWorkStopped: true;
  readonly providerEgressDisabled: true;
}
/** A hosted environment read through read-only transports while it runs in
 * recovery mode (ADR 0167). The bookmark is D1's write evidence: the capture
 * is kept only if the same bookmark is read again after the second pass. */
export interface HostedFrozenSourceAttestation {
  readonly kind: "hosted-read-only-bookmark";
  readonly sourceId: string;
  readonly environment: string;
  readonly startBookmark: string;
  readonly localOnly: false;
  readonly serviceMode: "recovery";
  readonly readOnlyTransport: true;
}
export type FrozenSourceAttestation = LocalFrozenSourceAttestation | HostedFrozenSourceAttestation;
export interface RecoveryTargetAttestation {
  readonly targetId: string;
  readonly localOnly: true;
  readonly serviceMode: "recovery";
  readonly noRuntimeStarted: true;
  readonly noProviderBindings: true;
  readonly noCronOrWebhookIngress: true;
}
/** Lease checks must be implemented; booleans alone are no proof of quiescence. */
export interface ExclusiveLease {
  assertHeld(): Promise<void>;
  close(): Promise<void>;
}

/** Raw bounded reader. Source identity/schema/table inventory are rechecked on BOTH passes. */
export interface SourcePort {
  lock(attestation: FrozenSourceAttestation): Promise<ExclusiveLease>;
  inspect(catalog: TrustedCatalog): Promise<BuildIdentity>;
  /** Keyset rowid order; one >1MiB row allowed alone, reject >16MiB BEFORE allocation.
   * Page slim IDs/size projections first; never fetch 128 potentially 16 MiB rows
   * then apply a JS budget. Read one raw row at a time or prove a SQL transfer
   * byte bound before fetching it. Adapter must preserve raw int64/type/bytes,
   * not trust JS-number D1 .all() output. */
  rows(
    table: TrustedTable,
    budget: { rows: number; encodedBytes: number; oversizedSingleRowBytes: number },
  ): AsyncIterable<RowRecord>;
  /** Complete bucket, including orphans, temporary/pending and deleted-row objects. */
  objects(): AsyncIterable<ObjectMetadata>;
  /** Bound read; unchanged source version+size; second pass reads bodies again. */
  objectBytes(metadata: ObjectMetadata, chunkBytes: number): AsyncIterable<Uint8Array>;
  /** Bounded raw-row pages + sequential object read/hash. Ready originals and
   * attachments MUST exist and match saved size/SHA; missing/corrupt => throw.
   * Pending/deleted reservations may be absent and are counted explicitly.
   * Existing optional objects must also match. No aggregate reference index.
   * This is an additional audit read, not an inventory substitute. */
  auditRequiredAssets(catalog: TrustedCatalog, lease: ExclusiveLease): Promise<AssetAudit>;
}
/** Never resolves archive keys to filesystem paths; exclusive numeric part names only. */
export interface ArchiveFilesPort {
  createPrivateDirectory(): Promise<void>; // brand-new directory 0700, no symlink ancestors
  writeExclusive(
    relativeName: string,
    mode: 0o600,
    bytes: AsyncIterable<Uint8Array>,
  ): Promise<void>;
  readBounded(relativeName: string, maximumBytes: number): AsyncIterable<Uint8Array>;
  /** Optional complete owned buffer: the adapter never reuses or mutates its
   * storage after return. The same file/size/identity checks remain required. */
  readOwnedBounded?(relativeName: string, maximumBytes: number): Promise<Uint8Array>;
  filenames(): AsyncIterable<string>; // bounded, no symlink/nonregular/hardlinked files
  fsyncFilesAndDirectory(): Promise<void>;
  publishCompleteExclusive(
    temporaryName: string,
    completeName: typeof COMPLETE_FILE,
  ): Promise<void>;
}
/** All methods are offline-only; migrations and bind templates come ONLY from catalog. */
export interface RestoreTargetPort {
  lockAndAssertEmpty(attestation: RecoveryTargetAttestation): Promise<ExclusiveLease>;
  migrateTrusted(catalog: TrustedCatalog): Promise<void>;
  assertNoApplicationRowsOrObjects(catalog: TrustedCatalog): Promise<void>;
  /** Bounded batches; >1MiB row alone <=16MiB. Archive tables already follow
   * trusted insertOrder; raw cells are never SQL fragments. Each row is a
   * separate statement with <=100 bindings (rowid + <=99 columns), SQL <100 KiB;
   * batching many separate statements never combines their bind counts.
   * TEXT bytes require trusted CAST(? AS TEXT), int64 decimal requires trusted
   * CAST(? AS INTEGER) when the target API cannot bind bigint losslessly. */
  insertRows(table: TrustedTable, rows: readonly RowRecord[]): Promise<void>;
  putObject(metadata: ObjectMetadata, chunks: AsyncIterable<Uint8Array>): Promise<void>;
  /** Also proves the trigger-rebuilt mail search index matches the restored rows. */
  foreignKeyCheck(): Promise<void>;
  /** Fresh read of all raw cells+restorable object attrs+bytes, using SourcePort rules. */
  inventory(catalog: TrustedCatalog): Promise<Inventory>;
  /** Same state-aware sequential audit as source, still under recovery/exclusive lease. */
  auditRequiredAssets(catalog: TrustedCatalog, lease: ExclusiveLease): Promise<AssetAudit>;
  markVerified(inventory: Inventory, assets: AssetAudit): Promise<void>; // retains recovery; no activation method
  markFailedClosed(code: FailureCode): Promise<void>; // partial target never usable/retried in-place
}
export type FailureCode =
  | "unsupported_bound"
  | "identity_mismatch"
  | "source_changed"
  | "source_not_frozen"
  | "target_not_empty"
  | "recovery_required"
  | "corrupt_archive"
  | "authentication_failed"
  | "io_failed"
  | "restore_mismatch"
  | "lease_lost"
  // An encrypted stored file needs the `MAIL_OBJECT_KEY` ring it was written under.
  | "stored_file_unreadable";
/** Never stores row values, object keys, credentials, SQL params or provider payloads. */
export interface BoundedReport {
  readonly phase: "capture" | "preflight" | "restore" | "verify";
  readonly complete: boolean;
  readonly rows: number;
  readonly objects: number;
  readonly logicalBytes: number;
  readonly failures: number;
  readonly examples: readonly {
    code: FailureCode;
    sequence?: number;
    table?: TableName;
    ordinal?: number;
  }[];
  readonly examplesTruncated: boolean;
  readonly assetAudit?: AssetAudit;
}

/** Coordinator API shape only; preflight authenticates EVERY part before target writes. */
export interface BackupCoordinator {
  capture(input: {
    source: SourcePort;
    archive: ArchiveFilesPort;
    catalog: TrustedCatalog;
    key: Uint8Array;
    frozenSource: FrozenSourceAttestation;
    signal?: AbortSignal;
  }): Promise<BoundedReport>;
  preflight(input: {
    archive: ArchiveFilesPort;
    catalog: TrustedCatalog;
    key: Uint8Array;
    signal?: AbortSignal;
  }): Promise<{ manifest: Manifest; report: BoundedReport }>;
  restoreFresh(input: {
    archive: ArchiveFilesPort;
    catalog: TrustedCatalog;
    key: Uint8Array;
    target: RestoreTargetPort;
    recoveryTarget: RecoveryTargetAttestation;
    signal?: AbortSignal;
  }): Promise<BoundedReport>;
}
