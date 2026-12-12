/** Restart-safe verified-restore identity and reviewed R2 receipt rebinding.
 *
 * A byte-exact fresh-bucket restore cannot reproduce R2 ETags/versions, so
 * restored `mail_import_object_attempt` receipts fail strict application reads.
 * This offline step never activates a target. It records a sealed attestation
 * of the verified target, then rebinds only receipts whose restored bytes match
 * the sealed object declaration, under a reviewed plan digest and a sealed
 * intent journal. Any restart re-proves the target against the archive before
 * continuing. Records live in an operator directory outside the archive and the
 * target; neither inventory changes shape. */
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { isAbsolute, join, normalize, parse, sep } from "node:path";
import { z } from "zod";
import type { BuildIdentity, TrustedCatalog } from "./catalog.ts";
import {
  LIMITS,
  assetAuditSchema,
  canonicalJson,
  identitySchema,
  digest,
  inventorySchema,
  type ArchiveFilesPort,
  type AssetAudit,
  type ExclusiveLease,
  type Inventory,
  type RecoveryTargetAttestation,
  type RowRecord,
  type SourcePort,
  type SqlCell,
} from "./format.ts";
import { preflight } from "./coordinator.ts";
import { scanInventory } from "./inventory.ts";

export class RestoreIdentityError extends Error {
  constructor(readonly code: RestoreIdentityFailure) {
    super(`restore_${code}`);
    this.name = "RestoreIdentityError";
  }
}
export type RestoreIdentityFailure =
  | "records_invalid"
  | "records_exist"
  | "authentication_failed"
  | "identity_mismatch"
  | "restore_mismatch"
  | "receipt_unverifiable"
  | "receipt_changed"
  | "plan_not_reviewed"
  | "unsupported_bound";
const fail = (code: RestoreIdentityFailure): never => {
  throw new RestoreIdentityError(code);
};

export interface ReceiptRow {
  rowid: string;
  id: string;
  organizationId: string;
  objectId: string;
  objectKey: string;
  etag: string;
  version: string;
  objectSize: number | null;
  objectSha256: string | null;
  objectState: string | null;
}
export interface StoredObjectReceipt {
  size: number;
  etag: string;
  version: string;
  sha256: string;
}
export interface ReceiptReplacement {
  id: string;
  organizationId: string;
  from: { etag: string; version: string };
  to: { etag: string; version: string };
}
/** Offline port over a verified (or persisted, reopened) quarantined target.
 * It has no activation method and cannot change anything except a receipt
 * named by a reviewed replacement whose current value is `from` or `to`. */
export interface VerifiedTargetPort {
  lockVerified(attestation: RecoveryTargetAttestation): Promise<ExclusiveLease>;
  inspectVerified(
    catalog: TrustedCatalog,
  ): Promise<{ identity: BuildIdentity; schemaSha256: string }>;
  readonly reader: Pick<SourcePort, "rows" | "objects" | "objectBytes">;
  auditRequiredAssets(catalog: TrustedCatalog, lease: ExclusiveLease): Promise<AssetAudit>;
  /** Ready attempts with both receipt cells, keyset rowid order. */
  readyReceipts(
    lease: ExclusiveLease,
    after: string | undefined,
    limit: number,
  ): Promise<ReceiptRow[]>;
  /** Current target receipt plus a bounded SHA256 of bytes pinned to that receipt. */
  objectReceipt(lease: ExclusiveLease, key: string): Promise<StoredObjectReceipt | null>;
  replaceReceipts(lease: ExclusiveLease, entries: readonly ReceiptReplacement[]): Promise<void>;
}

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const uuid = z.uuid();
// R2 ETags/versions are short opaque ASCII tokens; anything else fails closed.
const receiptToken = z.string().regex(/^[\x21-\x7e]{1,256}$/);
const receiptPair = z.object({ etag: receiptToken, version: receiptToken }).strict();
const attestationSchema = z
  .object({
    format: z.literal("senlo-service-restore-attestation-v1"),
    generation: z.union([z.literal(1), z.literal(2)]),
    restoreId: uuid,
    backupId: uuid,
    manifestSha256: hex64,
    identity: identitySchema,
    targetId: z.string().min(1).max(128),
    schemaSha256: hex64,
    inventory: inventorySchema,
    assets: assetAuditSchema,
    previousSha256: hex64.nullable(),
    rebinding: z
      .object({ intentSha256: hex64, planSha256: hex64, receipts: z.number().int().min(0) })
      .strict()
      .nullable(),
    attestedAt: z.iso.datetime(),
  })
  .strict()
  .refine((v) =>
    v.generation === 1
      ? v.previousSha256 === null && v.rebinding === null
      : v.previousSha256 !== null && v.rebinding !== null,
  );
export type RestoreAttestation = z.infer<typeof attestationSchema>;
const intentEntrySchema = z
  .object({
    rowid: z.string().regex(/^-?[0-9]{1,20}$/),
    id: z.string().min(1).max(128),
    organizationId: z.string().min(1).max(128),
    size: z.number().int().min(0).max(LIMITS.objectBytes),
    sha256: hex64,
    from: receiptPair,
    to: receiptPair,
  })
  .strict();
type IntentEntry = z.infer<typeof intentEntrySchema>;
const intentSchema = z
  .object({
    format: z.literal("senlo-service-receipt-rebinding-v1"),
    restoreId: uuid,
    attestationSha256: hex64,
    planSha256: hex64,
    receipts: z.array(intentEntrySchema).max(LIMITS.totalRows),
  })
  .strict();
type RebindingIntent = z.infer<typeof intentSchema>;

// ---- sealed records -------------------------------------------------------

const MAGIC = Buffer.from("senlo-restore-record-v1\n");
const RECORDS = {
  attestation1: { file: "attestation-1.sra", kind: "attestation", bound: 64 * 1024 },
  intent: { file: "rebinding-intent.sra", kind: "rebinding-intent", bound: 48 * 1024 * 1024 },
  attestation2: { file: "attestation-2.sra", kind: "attestation", bound: 64 * 1024 },
} as const;
type RecordName = keyof typeof RECORDS;
function recordKey(key: Uint8Array, kind: string) {
  if (key.length !== LIMITS.backupKeyBytes) fail("authentication_failed");
  return Buffer.from(
    hkdfSync("sha256", key, Buffer.alloc(0), `senlo-service-restore-${kind}-v1`, 32),
  );
}
export function sealRestoreRecord(key: Uint8Array, kind: string, record: unknown): Buffer {
  const nonce = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", recordKey(key, kind), nonce);
  cipher.setAAD(Buffer.concat([MAGIC, Buffer.from(kind)]));
  const body = Buffer.concat([cipher.update(canonicalJson(record), "utf8"), cipher.final()]);
  return Buffer.concat([MAGIC, nonce, body, cipher.getAuthTag()]);
}
export function openRestoreRecord(key: Uint8Array, kind: string, sealed: Buffer): unknown {
  if (sealed.length < MAGIC.length + 28 || !sealed.subarray(0, MAGIC.length).equals(MAGIC))
    fail("records_invalid");
  const nonce = sealed.subarray(MAGIC.length, MAGIC.length + 12),
    tag = sealed.subarray(sealed.length - 16),
    decipher = createDecipheriv("aes-256-gcm", recordKey(key, kind), nonce);
  decipher.setAAD(Buffer.concat([MAGIC, Buffer.from(kind)]));
  decipher.setAuthTag(tag);
  let text: string;
  try {
    text = Buffer.concat([
      decipher.update(sealed.subarray(MAGIC.length + 12, sealed.length - 16)),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return fail("authentication_failed");
  }
  const value: unknown = JSON.parse(text);
  if (canonicalJson(value) !== text) fail("records_invalid");
  return value;
}

/** Private operator directory: 0700 root, 0600 single-link files, exclusive
 * NOFOLLOW creation with file and directory fsync. Like the archive files, this
 * assumes exclusive local process access rather than a hostile same-UID jail. */
export class RestoreRecordFiles {
  readonly directory: string;
  #identity: Stats | undefined;
  constructor(directory: string) {
    if (
      !isAbsolute(directory) ||
      directory !== normalize(directory) ||
      directory === parse(directory).root ||
      directory.includes("\0")
    )
      fail("records_invalid");
    this.directory = directory;
  }
  static #private(stats: Stats, mode: number) {
    return (
      (stats.mode & 0o777) === mode &&
      (typeof process.getuid !== "function" || stats.uid === process.getuid())
    );
  }
  async #parents(path: string) {
    const root = parse(path).root;
    let current = root;
    for (const segment of path.slice(root.length).split(sep).filter(Boolean)) {
      current = join(current, segment);
      const stats = await lstat(current);
      if (!stats.isDirectory() || stats.isSymbolicLink()) fail("records_invalid");
    }
  }
  async #root() {
    await this.#parents(this.directory);
    const stats = await lstat(this.directory);
    if (
      !RestoreRecordFiles.#private(stats, 0o700) ||
      (this.#identity && (stats.ino !== this.#identity.ino || stats.dev !== this.#identity.dev))
    )
      fail("records_invalid");
    this.#identity ??= stats;
  }
  async create() {
    await this.#parents(parse(this.directory).dir);
    try {
      await mkdir(this.directory, { mode: 0o700 });
    } catch {
      fail("records_exist");
    }
    await this.#root();
  }
  async exists(name: RecordName): Promise<boolean> {
    await this.#root();
    try {
      await lstat(join(this.directory, RECORDS[name].file));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  async write(name: RecordName, bytes: Buffer) {
    await this.#root();
    if (bytes.length > RECORDS[name].bound) fail("unsupported_bound");
    let handle;
    try {
      handle = await open(
        join(this.directory, RECORDS[name].file),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
    } catch {
      return fail("records_exist");
    }
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const directory = await open(this.directory, constants.O_RDONLY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  async read(name: RecordName): Promise<Buffer> {
    await this.#root();
    const path = join(this.directory, RECORDS[name].file),
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stats = await handle.stat();
      if (
        !stats.isFile() ||
        stats.nlink !== 1 ||
        !RestoreRecordFiles.#private(stats, 0o600) ||
        stats.size > RECORDS[name].bound
      )
        fail("records_invalid");
      const bytes = await handle.readFile();
      if (bytes.length !== stats.size) fail("records_invalid");
      return bytes;
    } finally {
      await handle.close();
    }
  }
}

// ---- verification ---------------------------------------------------------

const RECEIPT_TABLE = "mail_import_object_attempt";
const textCell = (value: string): SqlCell => ({
  type: "text",
  bytesBase64: Buffer.from(value, "utf8").toString("base64"),
});
const sameCell = (a: SqlCell | undefined, b: SqlCell) => canonicalJson(a) === canonicalJson(b);

/** Inventory of the target as it was before journaled receipt replacements.
 * A journaled row may hold its `from` or `to` receipt; any other value, or an
 * unjournaled change, makes the reconstructed inventory differ. */
async function originalInventory(
  target: VerifiedTargetPort,
  catalog: TrustedCatalog,
  intent?: RebindingIntent,
): Promise<Inventory> {
  const table = catalog.tables.find((entry) => entry.name === RECEIPT_TABLE);
  if (!table) return fail("identity_mismatch");
  const column = (name: string) => {
    const index = table.columns.indexOf(name);
    if (index < 0) fail("identity_mismatch");
    return index;
  };
  const [idAt, etagAt, versionAt] = [column("id"), column("etag"), column("version")];
  const journal = new Map((intent?.receipts ?? []).map((entry) => [entry.rowid, entry]));
  const reader: Pick<SourcePort, "rows" | "objects" | "objectBytes"> = {
    objects: () => target.reader.objects(),
    objectBytes: (metadata, chunk) => target.reader.objectBytes(metadata, chunk),
    rows: (trusted, rowBudget) => {
      const rows = target.reader.rows(trusted, rowBudget);
      if (trusted.name !== RECEIPT_TABLE || !journal.size) return rows;
      return (async function* () {
        for await (const row of rows) {
          const entry = journal.get(row.rowid);
          if (!entry) {
            yield row;
            continue;
          }
          if (!sameCell(row.cells[idAt], textCell(entry.id))) fail("restore_mismatch");
          const current = [row.cells[etagAt], row.cells[versionAt]];
          if (
            sameCell(current[0], textCell(entry.to.etag)) &&
            sameCell(current[1], textCell(entry.to.version))
          ) {
            const cells = [...row.cells];
            cells[etagAt] = textCell(entry.from.etag);
            cells[versionAt] = textCell(entry.from.version);
            yield { ...row, cells } satisfies RowRecord;
          } else yield row;
        }
      })();
    },
  };
  const { sourceEvidenceSha256: _, ...inventory } = await scanInventory(reader, catalog);
  return inventory;
}
const sealedDigest = (bytes: Buffer) => digest(bytes);

export interface RestoreState {
  phase: "verified" | "rebinding" | "rebound";
  restoreId: string;
  attestation: RestoreAttestation;
  attestationSha256: string;
  intent?: RebindingIntent;
  intentSha256?: string;
}

async function readState(files: RestoreRecordFiles, key: Uint8Array) {
  const first = await files.read("attestation1"),
    attestation = attestationSchema.parse(openRestoreRecord(key, "attestation", first));
  if (attestation.generation !== 1) fail("records_invalid");
  const state: RestoreState = {
    phase: "verified",
    restoreId: attestation.restoreId,
    attestation,
    attestationSha256: sealedDigest(first),
  };
  if (await files.exists("intent")) {
    const sealed = await files.read("intent"),
      intent = intentSchema.parse(openRestoreRecord(key, "rebinding-intent", sealed));
    if (
      intent.restoreId !== state.restoreId ||
      intent.attestationSha256 !== state.attestationSha256
    )
      fail("records_invalid");
    state.phase = "rebinding";
    state.intent = intent;
    state.intentSha256 = sealedDigest(sealed);
  }
  if (await files.exists("attestation2")) {
    if (!state.intent) fail("records_invalid");
    const sealed = await files.read("attestation2"),
      second = attestationSchema.parse(openRestoreRecord(key, "attestation", sealed));
    const {
      inventory: _a,
      generation: _g,
      previousSha256,
      rebinding,
      attestedAt: _t,
      ...rest
    } = second;
    const {
      inventory: _b,
      generation: _h,
      previousSha256: _p,
      rebinding: _r,
      attestedAt: _u,
      ...base
    } = attestation;
    if (
      second.generation !== 2 ||
      !rebinding ||
      previousSha256 !== state.attestationSha256 ||
      rebinding.intentSha256 !== state.intentSha256 ||
      rebinding.planSha256 !== state.intent!.planSha256 ||
      rebinding.receipts !== state.intent!.receipts.length ||
      canonicalJson(rest) !== canonicalJson(base)
    )
      fail("records_invalid");
    state.phase = "rebound";
    state.attestation = second;
    state.attestationSha256 = sealedDigest(sealed);
  }
  return state;
}

/** Re-prove a target from its sealed records alone; nothing held in memory by
 * an earlier process is trusted. */
async function prove(
  target: VerifiedTargetPort,
  attestation: RecoveryTargetAttestation,
  catalog: TrustedCatalog,
  state: RestoreState,
  lease: ExclusiveLease,
) {
  const base = state.attestation;
  if (attestation.targetId !== base.targetId) fail("identity_mismatch");
  const inspected = await target.inspectVerified(catalog);
  if (
    canonicalJson(inspected.identity) !== canonicalJson(base.identity) ||
    inspected.schemaSha256 !== base.schemaSha256
  )
    fail("identity_mismatch");
  await lease.assertHeld();
  const inventory =
    state.phase === "rebound"
      ? await originalInventory(target, catalog)
      : await originalInventory(target, catalog, state.intent);
  // The inventory covers every raw cell and object byte, so equality also fixes
  // the asset audit already recorded when this attestation was written.
  if (canonicalJson(inventory) !== canonicalJson(base.inventory)) fail("restore_mismatch");
}

async function withLease<T>(
  target: VerifiedTargetPort,
  attestation: RecoveryTargetAttestation,
  run: (lease: ExclusiveLease) => Promise<T>,
) {
  const lease = await target.lockVerified(attestation);
  try {
    return await run(lease);
  } finally {
    await lease.close();
  }
}

export interface RestoreIdentityInput {
  directory: string;
  key: Uint8Array;
  catalog: TrustedCatalog;
  target: VerifiedTargetPort;
  recoveryTarget: RecoveryTargetAttestation;
}

/** Authenticate the archive again, prove the verified target equals it and
 * publish the generation-1 attestation into a brand-new operator directory. */
export async function attestVerifiedRestore(
  input: RestoreIdentityInput & { archive: ArchiveFilesPort },
): Promise<{ restoreId: string; attestationSha256: string }> {
  const { manifest } = await preflight({
    archive: input.archive,
    catalog: input.catalog,
    key: input.key,
  });
  const files = new RestoreRecordFiles(input.directory);
  return withLease(input.target, input.recoveryTarget, async (lease) => {
    const inspected = await input.target.inspectVerified(input.catalog);
    if (canonicalJson(inspected.identity) !== canonicalJson(manifest.identity))
      fail("identity_mismatch");
    const inventory = await originalInventory(input.target, input.catalog);
    const { sourceEvidenceSha256: _, ...expected } = manifest.firstPass;
    if (canonicalJson(inventory) !== canonicalJson(expected)) fail("restore_mismatch");
    const assets = await input.target.auditRequiredAssets(input.catalog, lease);
    if (canonicalJson(assets) !== canonicalJson(manifest.requiredAssetAudit))
      fail("restore_mismatch");
    await lease.assertHeld();
    const attestation = attestationSchema.parse({
      format: "senlo-service-restore-attestation-v1",
      generation: 1,
      restoreId: randomUUID(),
      backupId: manifest.backupId,
      manifestSha256: digest(Buffer.from(canonicalJson(manifest))),
      identity: inspected.identity,
      targetId: input.recoveryTarget.targetId,
      schemaSha256: inspected.schemaSha256,
      inventory,
      assets,
      previousSha256: null,
      rebinding: null,
      attestedAt: new Date().toISOString(),
    });
    const sealed = sealRestoreRecord(input.key, "attestation", attestation);
    await files.create();
    await files.write("attestation1", sealed);
    return { restoreId: attestation.restoreId, attestationSha256: sealedDigest(sealed) };
  });
}

/** Restart entry point: authenticate the records, then re-read the whole
 * target. A partially applied rebinding is proved through its journal. */
export async function resumeVerifiedRestore(input: RestoreIdentityInput) {
  const files = new RestoreRecordFiles(input.directory),
    state = await readState(files, input.key);
  await withLease(input.target, input.recoveryTarget, (lease) =>
    prove(input.target, input.recoveryTarget, input.catalog, state, lease),
  );
  return {
    phase: state.phase,
    restoreId: state.restoreId,
    attestationSha256: state.attestationSha256,
    receipts: state.intent?.receipts.length ?? 0,
  };
}

async function computePlan(target: VerifiedTargetPort, lease: ExclusiveLease, state: RestoreState) {
  const receipts: IntentEntry[] = [];
  let unchanged = 0,
    after: string | undefined;
  for (;;) {
    await lease.assertHeld();
    const page = await target.readyReceipts(lease, after, 64);
    for (const row of page) {
      if (
        row.objectState !== "ready" ||
        row.objectSize === null ||
        row.objectSha256 === null ||
        !receiptPair.safeParse({ etag: row.etag, version: row.version }).success
      )
        fail("receipt_unverifiable");
      const stored = await target.objectReceipt(lease, row.objectKey);
      // Authority is the sealed declaration digest, not the historical ETag.
      if (!stored || stored.size !== row.objectSize || stored.sha256 !== row.objectSha256)
        fail("receipt_unverifiable");
      const to = receiptPair.safeParse({ etag: stored!.etag, version: stored!.version });
      if (!to.success) fail("receipt_unverifiable");
      if (row.etag === stored!.etag && row.version === stored!.version) unchanged++;
      else
        receipts.push({
          rowid: row.rowid,
          id: row.id,
          organizationId: row.organizationId,
          size: stored!.size,
          sha256: stored!.sha256,
          from: { etag: row.etag, version: row.version },
          to: to.data!,
        });
      if (receipts.length > LIMITS.totalRows) fail("unsupported_bound");
    }
    if (page.length < 64) break;
    after = page.at(-1)!.rowid;
  }
  const planSha256 = digest(
    Buffer.from(
      canonicalJson({
        format: "senlo-service-receipt-plan-v1",
        restoreId: state.restoreId,
        attestationSha256: state.attestationSha256,
        receipts,
      }),
    ),
  );
  return { receipts, unchanged, planSha256 };
}

/** Read-only review step. Returns counts and the digest an operator approves. */
export async function planReceiptRebinding(input: RestoreIdentityInput) {
  const files = new RestoreRecordFiles(input.directory),
    state = await readState(files, input.key);
  return withLease(input.target, input.recoveryTarget, async (lease) => {
    await prove(input.target, input.recoveryTarget, input.catalog, state, lease);
    if (state.phase !== "verified")
      return {
        phase: state.phase,
        planSha256: state.intent!.planSha256,
        receipts: state.intent!.receipts.length,
        unchanged: null,
      };
    const plan = await computePlan(input.target, lease, state);
    return {
      phase: state.phase,
      planSha256: plan.planSha256,
      receipts: plan.receipts.length,
      unchanged: plan.unchanged,
    };
  });
}

/** Apply exactly the reviewed plan. Idempotent across restarts: the intent is
 * journaled before any write, rows move only from `from` to `to`, and the
 * generation-2 attestation is published last. */
export async function applyReceiptRebinding(
  input: RestoreIdentityInput & { reviewedPlanSha256: string },
) {
  const files = new RestoreRecordFiles(input.directory);
  let state = await readState(files, input.key);
  if (state.phase === "rebound") {
    if (state.intent!.planSha256 !== input.reviewedPlanSha256) fail("plan_not_reviewed");
    await withLease(input.target, input.recoveryTarget, (lease) =>
      prove(input.target, input.recoveryTarget, input.catalog, state, lease),
    );
    return {
      phase: state.phase,
      restoreId: state.restoreId,
      receipts: state.intent!.receipts.length,
    };
  }
  return withLease(input.target, input.recoveryTarget, async (lease) => {
    await prove(input.target, input.recoveryTarget, input.catalog, state, lease);
    if (state.phase === "verified") {
      const plan = await computePlan(input.target, lease, state);
      if (plan.planSha256 !== input.reviewedPlanSha256) fail("plan_not_reviewed");
      const intent = intentSchema.parse({
        format: "senlo-service-receipt-rebinding-v1",
        restoreId: state.restoreId,
        attestationSha256: state.attestationSha256,
        planSha256: plan.planSha256,
        receipts: plan.receipts,
      });
      await lease.assertHeld();
      await files.write("intent", sealRestoreRecord(input.key, "rebinding-intent", intent));
      state = await readState(files, input.key);
    } else if (state.intent!.planSha256 !== input.reviewedPlanSha256) fail("plan_not_reviewed");
    const intent = state.intent!;
    // Bytes are re-verified at apply time; a changed object stops the rebind.
    const keys = new Map<string, string>();
    for (let after: string | undefined; ;) {
      const page = await input.target.readyReceipts(lease, after, 64);
      for (const row of page) keys.set(row.rowid, row.objectKey);
      if (page.length < 64) break;
      after = page.at(-1)!.rowid;
    }
    for (const entry of intent.receipts) {
      await lease.assertHeld();
      const key = keys.get(entry.rowid);
      const stored = key ? await input.target.objectReceipt(lease, key) : null;
      if (
        !stored ||
        stored.size !== entry.size ||
        stored.sha256 !== entry.sha256 ||
        stored.etag !== entry.to.etag ||
        stored.version !== entry.to.version
      )
        fail("receipt_changed");
    }
    for (let index = 0; index < intent.receipts.length; index += 32) {
      await lease.assertHeld();
      await input.target.replaceReceipts(
        lease,
        intent.receipts.slice(index, index + 32).map(({ id, organizationId, from, to }) => ({
          id,
          organizationId,
          from,
          to,
        })),
      );
    }
    // Every journaled receipt must now be current; the reconstructed original
    // inventory must still equal the attested restore.
    let rebound = 0;
    for (let after: string | undefined; ;) {
      const page = await input.target.readyReceipts(lease, after, 64);
      for (const row of page) {
        const stored = await input.target.objectReceipt(lease, row.objectKey);
        if (!stored || stored.etag !== row.etag || stored.version !== row.version)
          fail("receipt_changed");
        rebound++;
      }
      if (page.length < 64) break;
      after = page.at(-1)!.rowid;
    }
    await prove(input.target, input.recoveryTarget, input.catalog, state, lease);
    const { sourceEvidenceSha256: _, ...current } = await scanInventory(
      input.target.reader,
      input.catalog,
    );
    const assets = await input.target.auditRequiredAssets(input.catalog, lease);
    const second = attestationSchema.parse({
      ...state.attestation,
      generation: 2,
      inventory: current,
      assets,
      previousSha256: state.attestationSha256,
      rebinding: {
        intentSha256: state.intentSha256!,
        planSha256: intent.planSha256,
        receipts: intent.receipts.length,
      },
      attestedAt: new Date().toISOString(),
    });
    await lease.assertHeld();
    await files.write("attestation2", sealRestoreRecord(input.key, "attestation", second));
    return {
      phase: "rebound" as const,
      restoreId: state.restoreId,
      receipts: intent.receipts.length,
      current: rebound,
    };
  });
}
