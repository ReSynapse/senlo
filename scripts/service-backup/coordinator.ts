import { randomBytes, randomUUID } from "node:crypto";
import {
  canonicalJson,
  COMPLETE_FILE,
  dataFile,
  digest,
  LIMITS,
  TABLE_COUNT,
  manifestSchema,
  ZERO_SHA256,
  type ArchiveFilesPort,
  type BackupCoordinator,
  type BoundedReport,
  type FailureCode,
  type Manifest,
  type PartHeader,
  type PlaintextFrame,
  type SourceInventory,
} from "./format.ts";
import { decodeFramesWithBytes, openPart, sealPart } from "./codec.ts";
import { COMPLETE_TEMP_FILE } from "./fs.ts";
import { InventoryVerifier, scanInventory } from "./inventory.ts";
import { releaseTransientMemory } from "./resource.ts";

export class BackupOperationError extends Error {
  constructor(readonly code: FailureCode) {
    super(`backup_${code}`);
  }
}
function requireSame(a: unknown, b: unknown, code: FailureCode) {
  if (canonicalJson(a) !== canonicalJson(b)) throw new BackupOperationError(code);
}
function failure(error: unknown): FailureCode {
  if (error instanceof BackupOperationError) return error.code;
  const codes: readonly FailureCode[] = [
    "unsupported_bound",
    "identity_mismatch",
    "source_changed",
    "source_not_frozen",
    "target_not_empty",
    "recovery_required",
    "corrupt_archive",
    "authentication_failed",
    "io_failed",
    "restore_mismatch",
    "lease_lost",
    "stored_file_unreadable",
  ];
  if (error instanceof Error && "code" in error && codes.includes(error.code as FailureCode))
    return error.code as FailureCode;
  const message = error instanceof Error ? error.message : "";
  if (codes.includes(message as FailureCode)) return message as FailureCode;
  if (message.includes("authenticat")) return "authentication_failed";
  if (message.includes("lease")) return "lease_lost";
  if (message.includes("bound") || message.includes("too_large")) return "unsupported_bound";
  return "io_failed";
}
function report(
  phase: BoundedReport["phase"],
  inventory?: SourceInventory,
  code?: FailureCode,
): BoundedReport {
  return {
    phase,
    complete: !code,
    rows: inventory?.rows ?? 0,
    objects: inventory?.objects ?? 0,
    logicalBytes: inventory?.logicalBytes ?? 0,
    failures: code ? 1 : 0,
    examples: code ? [{ code }] : [],
    examplesTruncated: false,
  };
}
async function* one(bytes: Uint8Array) {
  yield bytes;
}
const envelopeLimit = LIMITS.dataPartPlaintextBytes + LIMITS.headerBytes + 28;
async function read(archive: ArchiveFilesPort, name: string, bound: number): Promise<Buffer> {
  if (archive.readOwnedBounded) {
    const bytes = await archive.readOwnedBounded(name, bound);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > bound)
      throw new BackupOperationError("unsupported_bound");
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of archive.readBounded(name, bound)) {
    size += chunk.length;
    if (size > bound) throw new BackupOperationError("unsupported_bound");
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts, size);
}
function open(bytes: Uint8Array, key: Uint8Array) {
  try {
    return openPart(bytes, key);
  } catch (error) {
    if (error instanceof Error && error.message.includes("authenticat"))
      throw new BackupOperationError("authentication_failed");
    throw new BackupOperationError("corrupt_archive");
  }
}
async function* archiveFrames(
  input: Parameters<BackupCoordinator["preflight"]>[0],
  manifest: Manifest,
  completeHeader: PartHeader,
): AsyncGenerator<PlaintextFrame> {
  const verifier = new InventoryVerifier(input.catalog);
  let previous = ZERO_SHA256;
  for (let sequence = 1; sequence <= manifest.dataParts; sequence++) {
    input.signal?.throwIfAborted();
    let sealed: Buffer | undefined = await read(input.archive, dataFile(sequence), envelopeLimit);
    let opened: ReturnType<typeof open> | undefined = open(sealed, input.key);
    const { header } = opened;
    if (
      header.kind !== "data" ||
      header.sequence !== sequence ||
      header.backupId !== manifest.backupId ||
      header.saltBase64 !== completeHeader.saltBase64 ||
      header.previousSealedSha256 !== previous
    )
      throw new BackupOperationError("corrupt_archive");
    previous = digest(sealed);
    sealed = undefined;
    for (const { frame, encoded } of decodeFramesWithBytes(opened.plaintext)) {
      input.signal?.throwIfAborted();
      verifier.accept(frame, encoded);
      yield frame;
    }
    opened = undefined;
    await releaseTransientMemory();
  }
  if (previous !== manifest.lastSealedSha256 || completeHeader.previousSealedSha256 !== previous)
    throw new BackupOperationError("corrupt_archive");
  requireSame(verifier.finish(), manifest.firstPass, "corrupt_archive");
}
async function inspectArchive(input: Parameters<BackupCoordinator["preflight"]>[0]) {
  input.signal?.throwIfAborted();
  const { header, plaintext } = open(
    await read(
      input.archive,
      COMPLETE_FILE,
      LIMITS.manifestPlaintextBytes + LIMITS.headerBytes + 28,
    ),
    input.key,
  );
  if (header.kind !== "complete" || header.sequence !== 0)
    throw new BackupOperationError("corrupt_archive");
  let manifest: Manifest;
  try {
    const text = plaintext.toString("utf8");
    manifest = manifestSchema.parse(JSON.parse(text));
    if (canonicalJson(manifest) !== text || manifest.backupId !== header.backupId)
      throw new Error();
  } catch {
    throw new BackupOperationError("corrupt_archive");
  }
  requireSame(manifest.identity, input.catalog.identity, "identity_mismatch");
  let count = 0,
    complete = false;
  for await (const filename of input.archive.filenames()) {
    input.signal?.throwIfAborted();
    if (++count > manifest.dataParts + 1) throw new BackupOperationError("corrupt_archive");
    if (filename === COMPLETE_FILE) {
      if (complete) throw new BackupOperationError("corrupt_archive");
      complete = true;
    } else {
      const match = /^parts\/([0-9]{16})\.sbk$/.exec(filename);
      const sequence = match ? Number(match[1]) : 0;
      if (sequence < 1 || sequence > manifest.dataParts || dataFile(sequence) !== filename)
        throw new BackupOperationError("corrupt_archive");
    }
  }
  if (!complete || count !== manifest.dataParts + 1)
    throw new BackupOperationError("corrupt_archive");
  return { manifest, header };
}

export const capture: BackupCoordinator["capture"] = async (input) => {
  let lease: Awaited<ReturnType<typeof input.source.lock>> | undefined;
  let inventory: SourceInventory | undefined;
  try {
    input.signal?.throwIfAborted();
    if (input.key.length !== LIMITS.backupKeyBytes)
      throw new BackupOperationError("authentication_failed");
    lease = await input.source.lock(input.frozenSource);
    await lease.assertHeld();
    requireSame(
      await input.source.inspect(input.catalog),
      input.catalog.identity,
      "identity_mismatch",
    );
    await input.archive.createPrivateDirectory();
    const backupId = randomUUID(),
      saltBase64 = randomBytes(32).toString("base64"),
      capturedAt = new Date().toISOString();
    let sequence = 0,
      previous = ZERO_SHA256,
      partBytes = 0;
    let part: Buffer[] = [];
    // A writer may use smaller parts without narrowing the v1 reader's bound.
    // Oversized individual records still occupy one legal part of their own.
    const preferredPartBytes = 2 * LIMITS.objectChunkBytes;
    const flush = async () => {
      if (!partBytes) return;
      input.signal?.throwIfAborted();
      await lease!.assertHeld();
      if (++sequence > LIMITS.dataParts) throw new BackupOperationError("unsupported_bound");
      const header: PartHeader = {
        format: "senlo-service-backup-part-v1",
        backupId,
        saltBase64,
        kind: "data",
        sequence,
        previousSealedSha256: previous,
        plaintextBytes: partBytes,
      };
      const sealed = sealPart(header, Buffer.concat(part, partBytes), input.key);
      part = [];
      partBytes = 0;
      await input.archive.writeExclusive(dataFile(sequence), 0o600, one(sealed));
      previous = digest(sealed);
    };
    inventory = await scanInventory(input.source, input.catalog, {
      signal: input.signal,
      lease,
      onFrame: async (_frame, bytes) => {
        if (bytes.length > LIMITS.dataPartPlaintextBytes)
          throw new BackupOperationError("unsupported_bound");
        if (partBytes + bytes.length > preferredPartBytes) {
          await flush();
          await releaseTransientMemory();
        }
        // scanInventory gives this callback a fresh owned encoded frame;
        // it never changes that buffer after the callback returns.
        part.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        partBytes += bytes.length;
      },
    });
    await flush();
    await releaseTransientMemory();
    await lease.assertHeld();
    requireSame(
      await input.source.inspect(input.catalog),
      input.catalog.identity,
      "identity_mismatch",
    );
    const secondPass = await scanInventory(input.source, input.catalog, {
      signal: input.signal,
      lease,
    });
    requireSame(inventory, secondPass, "source_changed");
    const assets = await input.source.auditRequiredAssets(input.catalog, lease);
    await lease.assertHeld();
    input.signal?.throwIfAborted();
    const manifest = manifestSchema.parse({
      format: "senlo-service-backup-v1",
      complete: true,
      backupId,
      capturedAt,
      completedAt: new Date().toISOString(),
      identity: input.catalog.identity,
      scope: {
        applicationTables: TABLE_COUNT,
        bucket: "MAIL_FILES",
        allObjectsIncludingUnreferenced: true,
        allJournalStates: true,
      },
      frozenSource: {
        kind: input.frozenSource.kind,
        attestationSha256: digest(Buffer.from(canonicalJson(input.frozenSource))),
      },
      firstPass: inventory,
      secondPass,
      requiredAssetAudit: assets,
      dataParts: sequence,
      lastSealedSha256: previous,
    });
    const plaintext = Buffer.from(canonicalJson(manifest));
    if (plaintext.length > LIMITS.manifestPlaintextBytes)
      throw new BackupOperationError("unsupported_bound");
    await input.archive.fsyncFilesAndDirectory();
    await lease.assertHeld();
    input.signal?.throwIfAborted();
    const sealed = sealPart(
      {
        format: "senlo-service-backup-part-v1",
        backupId,
        saltBase64,
        kind: "complete",
        sequence: 0,
        previousSealedSha256: previous,
        plaintextBytes: plaintext.length,
      },
      plaintext,
      input.key,
    );
    await input.archive.writeExclusive(COMPLETE_TEMP_FILE, 0o600, one(sealed));
    await input.archive.fsyncFilesAndDirectory();
    await lease.assertHeld();
    input.signal?.throwIfAborted();
    await input.archive.publishCompleteExclusive(COMPLETE_TEMP_FILE, COMPLETE_FILE);
    return { ...report("capture", inventory), assetAudit: assets };
  } catch (error) {
    return report("capture", inventory, failure(error));
  } finally {
    await lease?.close();
  }
};

export const preflight: BackupCoordinator["preflight"] = async (input) => {
  try {
    const { manifest, header } = await inspectArchive(input);
    for await (const _frame of archiveFrames(input, manifest, header)) {
      /* authenticate every frame */
    }
    return {
      manifest,
      report: {
        ...report("preflight", manifest.firstPass),
        assetAudit: manifest.requiredAssetAudit,
      },
    };
  } catch (error) {
    if (error instanceof BackupOperationError) throw error;
    throw new BackupOperationError("corrupt_archive");
  }
};

export const restoreFresh: BackupCoordinator["restoreFresh"] = async (input) => {
  let lease: Awaited<ReturnType<typeof input.target.lockAndAssertEmpty>> | undefined;
  let inventory: SourceInventory | undefined;
  try {
    const checked = await preflight(input);
    inventory = checked.manifest.firstPass;
    const { manifest, header } = await inspectArchive(input);
    requireSame(manifest, checked.manifest, "corrupt_archive");
    lease = await input.target.lockAndAssertEmpty(input.recoveryTarget);
    await input.target.migrateTrusted(input.catalog);
    await input.target.assertNoApplicationRowsOrObjects(input.catalog);
    const frames = archiveFrames(input, manifest, header)[Symbol.asyncIterator]();
    let batch: Extract<PlaintextFrame, { tag: 1 }>["record"][] = [];
    let batchBytes = 0;
    let table: (typeof input.catalog.tables)[number] | undefined;
    const flush = async () => {
      if (!batch.length || !table) return;
      await lease!.assertHeld();
      input.signal?.throwIfAborted();
      const rows = batch.filter((record) => record.kind === "row");
      if (rows.length !== batch.length) throw new BackupOperationError("corrupt_archive");
      await input.target.insertRows(table, rows);
      batch = [];
      batchBytes = 0;
    };
    for (let next = await frames.next(); !next.done; next = await frames.next()) {
      await lease.assertHeld();
      input.signal?.throwIfAborted();
      const frame = next.value;
      if (frame.tag !== 1) throw new BackupOperationError("corrupt_archive");
      const record = frame.record;
      if (record.kind === "table_start")
        table = input.catalog.tables.find((entry) => entry.name === record.table);
      else if (record.kind === "row") {
        const bytes = Buffer.byteLength(canonicalJson(record)) + 5;
        if (
          batch.length &&
          (batch.length >= LIMITS.restoreBatchRows || batchBytes + bytes > LIMITS.restoreBatchBytes)
        )
          await flush();
        batch.push(record);
        batchBytes += bytes;
      } else if (record.kind === "table_end") {
        await flush();
        table = undefined;
      } else if (record.kind === "object_start") {
        await input.target.putObject(
          record.metadata,
          (async function* () {
            for (;;) {
              await lease!.assertHeld();
              input.signal?.throwIfAborted();
              const chunk = await frames.next();
              if (chunk.done) throw new BackupOperationError("corrupt_archive");
              if (chunk.value.tag === 2) yield chunk.value.bytes;
              else if (chunk.value.record.kind === "object_end") return;
              else throw new BackupOperationError("corrupt_archive");
            }
          })(),
        );
      } else throw new BackupOperationError("corrupt_archive");
    }
    await lease.assertHeld();
    await input.target.foreignKeyCheck();
    const restored = await input.target.inventory(input.catalog);
    const { sourceEvidenceSha256: _sourceEvidence, ...expected } = manifest.firstPass;
    requireSame(restored, expected, "restore_mismatch");
    const assets = await input.target.auditRequiredAssets(input.catalog, lease);
    requireSame(assets, manifest.requiredAssetAudit, "restore_mismatch");
    await lease.assertHeld();
    input.signal?.throwIfAborted();
    await input.target.markVerified(restored, assets);
    return { ...report("verify", inventory), assetAudit: assets };
  } catch (error) {
    const code = failure(error);
    if (lease) {
      try {
        await input.target.markFailedClosed(code);
      } catch {
        /* remains quarantined */
      }
    }
    return report("restore", inventory, code);
  } finally {
    await lease?.close();
  }
};

export const coordinator: BackupCoordinator = { capture, preflight, restoreFresh };
