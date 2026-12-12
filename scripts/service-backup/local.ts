import {
  repairRestoredAccountSecurity,
  type AccountSecurityRepairInput,
  type AccountSecurityRepairReceipt,
} from "./account-security-repair.ts";
import { RECOVERY_GUARD_TABLES, isRecoveryGuardTableName } from "./catalog-contract.ts";
import { pollBeforeDispatch } from "./miniflare-transport.ts";
/** Isolated, offline Miniflare storage, ephemeral unless a private persisted
 * target is requested for restart rehearsal. No application Worker, provider
 * bindings, scheduled work or hosted connection. */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join, normalize, parse } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  assertBuildIdentity,
  assertObservedD1Schema,
  classifyObservedTable,
  quoteIdentifier as q,
  sha256,
  type BuildIdentity,
  type MigrationHistoryEvidence,
  type ObservedSchema,
  type SchemaObject,
  type StorageProfile,
  type TrustedCatalog,
  type TrustedIndex,
  type TrustedTable,
} from "./catalog.ts";
import {
  LIMITS,
  canonicalJson,
  encodedRowBytes,
  objectMetadataSchema,
  rowRecordSchema,
  type AssetAudit,
  type ExclusiveLease,
  type FailureCode,
  type FrozenSourceAttestation,
  type HostedFrozenSourceAttestation,
  type Inventory,
  type ObjectMetadata,
  type RecoveryTargetAttestation,
  type RestoreTargetPort,
  type RowRecord,
  type SourcePort,
  type SqlCell,
} from "./format.ts";
import { scanInventory } from "./inventory.ts";
import { releaseTransientMemory } from "./resource.ts";
import { acquireBackupBindings } from "./lifecycle.ts";
import { inspectRowidMetadata } from "./rowid.ts";
import { auditOfflineSourcePublications } from "./source-publications.ts";
import { auditOfflineMappingVerificationIndexes } from "./import-mapping-index.ts";
import type { ReceiptRow, VerifiedTargetPort } from "./restore-identity.ts";
import {
  encryptedObjectStore,
  ObjectEncryptionError,
  workspaceKeyWrapping,
  type ObjectKeyPort,
} from "../../src/worker/object-encryption.ts";

/** D1 and workerd's SQLite answer at most 100 columns per statement. */
const D1_RESULT_COLUMNS = 100;
function columnGroups(columns: string[], size: number) {
  const groups: string[][] = [];
  for (let start = 0; start < columns.length; start += size)
    groups.push(columns.slice(start, start + size));
  return groups;
}
function fail(code: string): never {
  throw new Error(code);
}
/** Read-only workspace keys for audits; offline tools never create a key. */
type KeyWrapping = ReturnType<typeof workspaceKeyWrapping>;
function storedFileKeys(db: D1Database, wrapping: KeyWrapping | undefined): ObjectKeyPort {
  const opened = new Map<string, Promise<CryptoKey>>();
  return {
    current: async () => fail("stored_file_unreadable"),
    get(organizationId, version) {
      const id = `${organizationId}\0${version}`;
      let key = opened.get(id);
      if (!key) {
        key = (async () => {
          const row = await db
            .prepare(
              "SELECT wrapped_key FROM workspace_object_key WHERE organization_id=? AND version=?",
            )
            .bind(organizationId, version)
            .first<{ wrapped_key: string }>();
          if (!wrapping || !row) throw new ObjectEncryptionError();
          return wrapping.open(row.wrapped_key, organizationId, version);
        })();
        opened.set(id, key);
      }
      return key;
    },
  };
}
/** Plaintext view of stored files for audits; an unopenable file fails closed. */
function plaintextFiles(
  db: D1Database,
  bucket: R2Bucket,
  wrapping: KeyWrapping | undefined,
): R2Bucket {
  const store = encryptedObjectStore(bucket, storedFileKeys(db, wrapping), { strict: false });
  const guard = <T>(result: Promise<T>) =>
    result.catch((error: unknown) => {
      if (error instanceof ObjectEncryptionError) fail("stored_file_unreadable");
      throw error;
    });
  return {
    head: (key: string) => guard(store.head(key)),
    get: (key: string, options?: R2GetOptions) => guard(store.get(key, options)),
  } as R2Bucket;
}
const compareKeys = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
function realBits(value: number): string {
  if (Number.isNaN(value)) return fail("unsupported_sql_real");
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value);
  return bytes.toString("hex");
}
function cellFromSql(type: unknown, value: unknown): SqlCell {
  switch (type) {
    case "null":
      return { type: "null" };
    case "integer":
      if (typeof value !== "string") return fail("invalid_integer_projection");
      return { type: "integer", decimal: value };
    case "real":
      if (value === "+inf") return { type: "real", ieee754le: realBits(Infinity) };
      if (value === "-inf") return { type: "real", ieee754le: realBits(-Infinity) };
      if (typeof value !== "number") return fail("invalid_real_projection");
      return { type: "real", ieee754le: realBits(value) };
    case "text":
    case "blob":
      if (typeof value !== "string" || !/^(?:[0-9A-F]{2})*$/.test(value))
        return fail("invalid_byte_projection");
      return { type, bytesBase64: Buffer.from(value, "hex").toString("base64") };
    default:
      return fail("unsupported_sql_type");
  }
}
async function describeD1(db: D1Database): Promise<ObservedSchema> {
  type Column = {
    name: string;
    type: string;
    notnull: number;
    pk: number;
    dflt_value: string | null;
    hidden: number;
  };
  type Key = {
    id: number;
    seq: number;
    table: string;
    from: string;
    to: string;
    on_update: string;
    on_delete: string;
    match: string;
  };
  type Index = { name: string; unique: number; origin: string; partial: number };
  type IndexColumn = {
    cid: number;
    name: string | null;
    desc: number;
    coll: string | null;
    key: number;
  };
  // Inspect one table at a time. Batching only metadata avoids thousands of
  // separate storage round trips across repeated complete schema checks.
  async function metadata<T>(statements: readonly string[]): Promise<T[][]> {
    const results = await db.batch<T>(statements.map((statement) => db.prepare(statement)));
    if (
      results.length !== statements.length ||
      results.some((result) => !result.success || !Array.isArray(result.results))
    )
      fail("storage_metadata_incomplete");
    return results.map((result) => result.results);
  }
  const { results: objects } = await db
    .prepare(
      "SELECT type,name,tbl_name AS 'table',sql FROM sqlite_schema WHERE type IN ('table','index','view','trigger') ORDER BY type,name",
    )
    .all<SchemaObject>();
  const tables = [];
  for (const object of objects.filter((item) => item.type === "table")) {
    const classification = classifyObservedTable(object.name);
    const name = object.name;
    if (classification === "engine" || classification === "derived-index") {
      // D1 forbids PRAGMA access to private engine tables. Only their exact
      // reviewed names are classified; their cells are never application data.
      // FTS5 owns the derived index shapes; its virtual table DDL is checked exactly.
      tables.push({
        name,
        columns: [],
        columnDefinitions: [],
        foreignKeys: [],
        indexes: [],
        rowid: false,
      });
      continue;
    }
    // The physical schema already advertises index names. Read up to four with
    // the table metadata and empty rowid probe, at most eight statements per
    // RPC. Missing/additional index definitions still come from index_list
    // below; no schema results survive this inspection.
    const advertised = objects
      .filter((item) => item.type === "index" && item.table === name)
      .slice(0, 4);
    const { rowid, metadata: described } = await inspectRowidMetadata((withProbe) =>
      metadata<unknown>([
        `PRAGMA table_xinfo(${q(name)})`,
        `PRAGMA foreign_key_list(${q(name)})`,
        `PRAGMA index_list(${q(name)})`,
        ...(withProbe ? [`SELECT _rowid_ FROM ${q(name)} LIMIT 0`] : []),
        ...advertised.map((index) => `PRAGMA index_xinfo(${q(index.name)})`),
      ]),
    );
    const columns = described[0]! as Column[],
      rawKeys = described[1]! as Key[],
      rawIndexes = described[2]! as Index[];
    const groups = new Map<number, typeof rawKeys>();
    for (const key of rawKeys) groups.set(key.id, [...(groups.get(key.id) ?? []), key]);
    const foreignKeys = [...groups.values()]
      .map((group) => {
        group.sort((a, b) => a.seq - b.seq);
        const first = group[0]!;
        return {
          table: first.table,
          columns: group.map((key) => key.from),
          referencedColumns: group.map((key) => key.to),
          onUpdate: first.on_update.toLowerCase(),
          onDelete: first.on_delete.toLowerCase(),
          match: first.match.toLowerCase(),
        };
      })
      .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
    const indexes: TrustedIndex[] = [];
    const definitions = new Map(
      advertised.map((index, position) => [
        index.name,
        described[(rowid ? 4 : 3) + position]! as IndexColumn[],
      ]),
    );
    // Keep even an unexpected physical index inventory bounded per RPC.
    for (let offset = 0; offset < rawIndexes.length; offset += 8) {
      const page = rawIndexes.slice(offset, offset + 8);
      const missing = page.filter((index) => !definitions.has(index.name));
      const extra = missing.length
        ? await metadata<IndexColumn>(
            missing.map((index) => `PRAGMA index_xinfo(${q(index.name)})`),
          )
        : [];
      let position = 0;
      for (const index of page) {
        const cols = definitions.get(index.name) ?? extra[position++]!;
        indexes.push({
          name: index.name,
          unique: Boolean(index.unique),
          origin: index.origin,
          partial: Boolean(index.partial),
          sql:
            objects.find((item) => item.type === "index" && item.name === index.name)?.sql ?? null,
          columns: cols.map((col) => ({
            cid: col.cid,
            name: col.name,
            descending: Boolean(col.desc),
            collation: col.coll,
            key: Boolean(col.key),
          })),
        });
      }
    }
    indexes.sort((a, b) => a.name.localeCompare(b.name));
    tables.push({
      name,
      columns: columns.map((col) => col.name),
      columnDefinitions: columns.map((col) => ({
        name: col.name,
        type: col.type.toLowerCase(),
        notNull: Boolean(col.notnull),
        primaryKey: col.pk,
        defaultSql: col.dflt_value,
        hidden: col.hidden,
      })),
      foreignKeys,
      indexes,
      rowid,
    });
  }
  return { tables, objects };
}
function metadataOf(object: R2Object): ObjectMetadata {
  const http = object.httpMetadata ?? {};
  return objectMetadataSchema.parse({
    key: object.key,
    size: object.size,
    http: { ...http, ...(http.cacheExpiry ? { cacheExpiry: http.cacheExpiry.toISOString() } : {}) },
    custom: object.customMetadata ?? {},
    storageClass: object.storageClass ?? "",
    source: { etag: object.etag, version: object.version, uploaded: object.uploaded.toISOString() },
  });
}
function restorable(metadata: ObjectMetadata) {
  const { source: _, ...value } = metadata;
  return value;
}

export interface LocalBackupOptions {
  repositoryRoot: string;
  identity: BuildIdentity;
  id?: string;
  profile?: StorageProfile;
  /** Private 0700 directory for persisted D1/R2. A fresh runtime requires a new
   * directory; `reopen` opens an earlier verified target read-only except for
   * reviewed receipt rebinding, and requires the original `id`. */
  persistDirectory?: string;
  reopen?: boolean;
  /** The `MAIL_OBJECT_KEY` ring. Audits and receipt rebinding read encrypted
   * stored files through it; capture and restore copy stored bytes either way. */
  objectKey?: string;
  /** Read a hosted environment instead of starting local storage (ADR 0167).
   * The runtime is then a source only: no target, writer or repair method
   * runs, and `initialize` pins the observed schema without migrating. */
  hosted?: { db: D1Database; bucket: R2Bucket; attestation: HostedFrozenSourceAttestation };
}
export interface LocalBackupRuntime {
  readonly source: SourcePort;
  readonly target: RestoreTargetPort;
  readonly sourceAttestation: FrozenSourceAttestation;
  readonly targetAttestation: RecoveryTargetAttestation;
  /** Usable only once verified in this process or after `reopen`. */
  readonly verifiedTarget: VerifiedTargetPort;
  initialize(catalog: TrustedCatalog): Promise<void>;
  mutateOffline<T>(callback: (db: D1Database, bucket: R2Bucket) => Promise<T>): Promise<T>;
  /** Explicit privileged repair AFTER raw verification; service stays quarantined. */
  repairAccountSecurity(input: AccountSecurityRepairInput): Promise<AccountSecurityRepairReceipt>;
  status(): {
    state:
      | "empty"
      | "ready"
      | "failed"
      | "verified"
      | "reopened"
      | "security-repairing"
      | "security-repaired"
      | "disposed";
    locked: boolean;
    failure?: FailureCode;
    verified?: { inventory: Inventory; assets: AssetAudit };
    securityRepair?: AccountSecurityRepairReceipt;
  };
  dispose(): Promise<void>;
}

export async function createLocalBackupRuntime(
  options: LocalBackupOptions,
): Promise<LocalBackupRuntime> {
  const id = options.id ?? randomUUID(),
    profile = options.profile ?? "test-helper",
    persist = options.persistDirectory;
  if (options.reopen && (!persist || !options.id)) fail("reopen_requires_persisted_target");
  const hosted = options.hosted;
  if (hosted && (persist || options.reopen || profile !== "cf-managed"))
    fail("hosted_source_options_invalid");
  let wrapping: KeyWrapping | undefined;
  try {
    if (options.objectKey !== undefined) wrapping = workspaceKeyWrapping(options.objectKey);
  } catch {
    fail("stored_file_key_invalid");
  }
  if (persist) {
    if (!isAbsolute(persist) || persist !== normalize(persist) || persist === parse(persist).root)
      fail("persist_directory_invalid");
    if (!options.reopen) await mkdir(persist, { mode: 0o700 });
    const stats = await lstat(persist);
    if (
      !stats.isDirectory() ||
      stats.isSymbolicLink() ||
      (stats.mode & 0o777) !== 0o700 ||
      (typeof process.getuid === "function" && stats.uid !== process.getuid())
    )
      fail("persist_directory_invalid");
  }
  const mf = hosted
    ? undefined
    : pollBeforeDispatch(
        new Miniflare(
          convertV4MiniflareOptions({
            modules: true,
            script: "export default {fetch(){return new Response(null,{status:503})}}",
            d1Databases: { DB: persist ? "senlo-restore-target" : randomUUID() },
            r2Buckets: { MAIL_FILES: persist ? "senlo-restore-target" : randomUUID() },
            outboundService: () => new Response(null, { status: 503 }),
            ...(persist ? { resourcePersistencePath: persist } : {}),
          }),
        ),
      );
  const { db, bucket } = hosted
    ? { db: hosted.db, bucket: hosted.bucket }
    : await acquireBackupBindings(mf!);
  // Audits compare plaintext with D1 sizes and digests (ADR 0151).
  const files = plaintextFiles(db, bucket, wrapping);
  let state:
      | "empty"
      | "ready"
      | "failed"
      | "verified"
      | "reopened"
      | "security-repairing"
      | "security-repaired"
      | "disposed" = options.reopen ? "reopened" : "empty",
    failure: FailureCode | undefined,
    verified: { inventory: Inventory; assets: AssetAudit } | undefined,
    securityRepair: AccountSecurityRepairReceipt | undefined;
  let active: { token: symbol; role: "source" | "target" | "verified" | "security" } | undefined,
    mutating = false,
    initialized = Boolean(options.reopen);
  const sourceAttestation: FrozenSourceAttestation = hosted
    ? Object.freeze({ ...hosted.attestation, sourceId: id })
    : Object.freeze({
        kind: "local-offline-exclusive",
        sourceId: id,
        localOnly: true,
        allWritersStopped: true,
        ingressStopped: true,
        backgroundWorkStopped: true,
        providerEgressDisabled: true,
      });
  const targetAttestation: RecoveryTargetAttestation = Object.freeze({
    targetId: id,
    localOnly: true,
    serviceMode: "recovery",
    noRuntimeStarted: true,
    noProviderBindings: true,
    noCronOrWebhookIngress: true,
  });
  const usable = () => {
    if (state === "disposed") fail("lease_lost");
    if (state === "failed") fail("target_failed_closed");
  };
  const held = (role?: "source" | "target" | "verified" | "security") => {
    usable();
    if (!active || (role && active.role !== role)) fail("lease_lost");
  };
  const lock = async (role: "source" | "target", attestation: unknown) => {
    usable();
    if (active || mutating) fail("lease_unavailable");
    // A reopened target may only be inspected and rebound; never captured or restored into.
    if (state === "reopened") fail("recovery_required");
    if (hosted && role !== "source") fail("hosted_source_only");
    if (
      canonicalJson(attestation) !==
      canonicalJson(role === "source" ? sourceAttestation : targetAttestation)
    )
      fail(role === "source" ? "source_not_frozen" : "recovery_required");
    if (role === "source" && !initialized) fail("source_not_initialized");
    if (role === "target" && (state !== "empty" || initialized)) fail("target_not_empty");
    const token = Symbol();
    active = { token, role };
    return {
      assertHeld: async () => {
        held(role);
        if (active?.token !== token) fail("lease_lost");
      },
      close: async () => {
        if (active?.token === token) active = undefined;
      },
    } satisfies ExclusiveLease;
  };
  const ownedTable = (table: TrustedTable) => {
    if (!catalogHeld) fail("schema_not_inspected");
    const trusted = catalogHeld.tables.find((item) => item.name === table.name);
    if (!trusted || canonicalJson(trusted) !== canonicalJson(table)) fail("untrusted_table");
    return trusted;
  };
  let catalogHeld: TrustedCatalog | undefined;
  let schemaFingerprint: string | undefined;
  async function history(): Promise<MigrationHistoryEvidence | undefined> {
    const present = await db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='d1_migrations'")
      .first();
    if (!present) return undefined;
    const columns = (
      await db.prepare('PRAGMA table_xinfo("d1_migrations")').all<{ name: string }>()
    ).results.map((col) => col.name);
    return {
      columns,
      rows: await db.prepare('SELECT id,name,applied_at FROM "d1_migrations" ORDER BY id').raw(),
    };
  }
  async function inspect(catalog: TrustedCatalog) {
    held();
    assertBuildIdentity(options.identity, catalog.identity);
    const observed = await describeD1(db);
    if (schemaFingerprint !== sha256(canonicalJson(observed))) fail("identity_mismatch");
    assertObservedD1Schema(catalog, observed, profile, await history());
    catalogHeld = catalog;
    return { ...options.identity };
  }
  async function empty() {
    const objects = await bucket.list({ limit: 1 });
    if (objects.objects.length) fail("target_not_empty");
    const tables = (
      await db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
        .all<{ name: string }>()
    ).results;
    for (const table of tables) {
      const kind = classifyObservedTable(table.name);
      if (kind === "application" || kind === "development-capture") {
        const row = await db.prepare(`SELECT 1 AS present FROM ${q(table.name)} LIMIT 1`).first();
        if (row) fail("target_not_empty");
      }
    }
  }
  async function migrate(catalog: TrustedCatalog) {
    assertBuildIdentity(options.identity, catalog.identity);
    await empty();
    if (initialized) fail("already_initialized");
    for (const migration of catalog.migrations) {
      const sql = readFileSync(join(options.repositoryRoot, migration.relativeName), "utf8");
      if (sha256(sql) !== migration.sha256) fail("identity_mismatch");
    }
    const existing = (
      await db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all<{ name: string }>()
    ).results;
    if (existing.some((table) => classifyObservedTable(table.name) !== "engine"))
      fail("target_not_empty");
    for (const migration of catalog.migrations) {
      const statements = readFileSync(join(options.repositoryRoot, migration.relativeName), "utf8")
        .split("--> statement-breakpoint")
        .map((part) => part.trim())
        .filter(Boolean);
      await db.batch(statements.map((sql) => db.prepare(sql)));
    }
    if (profile === "cf-managed") {
      await db
        .prepare(
          "CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT,name TEXT UNIQUE,applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)",
        )
        .run();
      for (const migration of catalog.migrations)
        await db
          .prepare("INSERT INTO d1_migrations(name) VALUES (?)")
          .bind(migration.relativeName.split("/").at(-1)!)
          .run();
    }
    initialized = true;
    state = "ready";
    const observed = await describeD1(db);
    assertObservedD1Schema(catalog, observed, profile, await history());
    schemaFingerprint = sha256(canonicalJson(observed));
    catalogHeld = catalog;
  }
  async function* rows(
    tableInput: TrustedTable,
    budget: Parameters<SourcePort["rows"]>[1],
  ): AsyncIterable<RowRecord> {
    held();
    const table = ownedTable(tableInput);
    if (
      !Number.isSafeInteger(budget.rows) ||
      budget.rows < 1 ||
      !Number.isSafeInteger(budget.encodedBytes) ||
      budget.encodedBytes < 1 ||
      budget.oversizedSingleRowBytes > LIMITS.encodedRowBytes
    )
      fail("unsupported_bound");
    let after: string | undefined,
      ordinal = 0;
    // Hosted D1 answers at most 100 columns per statement (local SQLite allows 2000),
    // so a wide table's sizes and cells are read in several statements for the same row.
    const sizes = table.columns.map(
      (name, index) => `length(CAST(${q(name)} AS BLOB)) AS s${index}`,
    );
    const sizeProjection = sizes.slice(0, D1_RESULT_COLUMNS - 1).join(",");
    const moreSizes = columnGroups(sizes.slice(D1_RESULT_COLUMNS - 1), D1_RESULT_COLUMNS);
    const cells = table.columns.map((name, index) => {
      const col = q(name);
      return `typeof(${col}) AS t${index},CASE typeof(${col}) WHEN 'integer' THEN CAST(${col} AS TEXT) WHEN 'text' THEN hex(CAST(${col} AS BLOB)) WHEN 'blob' THEN hex(${col}) WHEN 'real' THEN CASE WHEN ${col}>1.7976931348623157e308 THEN '+inf' WHEN ${col} < -1.7976931348623157e308 THEN '-inf' ELSE ${col} END ELSE NULL END AS v${index}`;
    });
    const byRowid = (projection: string) =>
      `SELECT ${projection} FROM ${q(table.name)} WHERE _rowid_=CAST(? AS INTEGER)`;
    // Retain only these statement handles for this iterator. Each execution
    // still reads fresh data; size preflight and raw projection remain separate
    // so a legal oversized row never causes a multi-row RPC response.
    let firstSizes: D1PreparedStatement | undefined, nextSizes: D1PreparedStatement | undefined;
    const sizeRest = moreSizes.map((group) => db.prepare(byRowid(group.join(","))));
    const rawRows = columnGroups(cells, D1_RESULT_COLUMNS / 2).map((group) =>
      db.prepare(byRowid(group.join(","))),
    );
    while (true) {
      held();
      const stmt =
        after === undefined
          ? (firstSizes ??= db.prepare(
              `SELECT CAST(_rowid_ AS TEXT) AS rid,${sizeProjection} FROM ${q(table.name)} ORDER BY _rowid_ LIMIT 1`,
            ))
          : (nextSizes ??= db.prepare(
              `SELECT CAST(_rowid_ AS TEXT) AS rid,${sizeProjection} FROM ${q(table.name)} WHERE _rowid_>CAST(? AS INTEGER) ORDER BY _rowid_ LIMIT 1`,
            )).bind(after);
      const measured = await stmt.first<Record<string, string | number | null>>();
      if (!measured) break;
      const rid = String(measured.rid);
      for (const rest of sizeRest) {
        const part = await rest.bind(rid).first<Record<string, string | number | null>>();
        if (!part) fail("source_changed");
        Object.assign(measured, part);
      }
      let projected = 512;
      for (let i = 0; i < table.columns.length; i++) {
        const size = measured[`s${i}`] ?? 0;
        if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
          fail("unsupported_bound");
        projected += 100 + 4 * Math.ceil(size / 3);
      }
      if (projected > Math.min(budget.oversizedSingleRowBytes, LIMITS.encodedRowBytes))
        fail("unsupported_bound");
      let raw: Record<string, unknown> | null = {};
      for (const group of rawRows) {
        const part = await group.bind(rid).first<Record<string, unknown>>();
        if (!part) fail("source_changed");
        Object.assign(raw, part);
      }
      const row = rowRecordSchema.parse({
        kind: "row",
        table: table.name,
        ordinal,
        rowid: rid,
        cells: table.columns.map((_, i) => cellFromSql(raw![`t${i}`], raw![`v${i}`])),
      });
      // The yielded cells own their decoded values. Do not retain the larger
      // hex/JSON projection across the consumer's asynchronous capture work.
      raw = null;
      if (encodedRowBytes(row) > budget.oversizedSingleRowBytes) fail("unsupported_bound");
      held();
      yield row;
      after = rid;
      ordinal++;
    }
  }
  async function* objects(): AsyncIterable<ObjectMetadata> {
    held();
    let cursor: string | undefined, previous: string | undefined;
    do {
      held();
      const page = await bucket.list({
        limit: LIMITS.sourcePageRows,
        cursor,
        include: ["httpMetadata", "customMetadata"],
      });
      for (const object of page.objects) {
        held();
        const metadata = metadataOf(object);
        if (previous !== undefined && compareKeys(previous, metadata.key) >= 0)
          fail("source_changed");
        previous = metadata.key;
        yield metadata;
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  async function* objectBytes(
    metadata: ObjectMetadata,
    chunkBytes: number,
    store: R2Bucket = bucket,
  ): AsyncIterable<Uint8Array> {
    held();
    objectMetadataSchema.parse(metadata);
    if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > LIMITS.objectChunkBytes)
      fail("unsupported_bound");
    const head = await store.head(metadata.key);
    if (!head || canonicalJson(metadataOf(head)) !== canonicalJson(metadata))
      fail("source_changed");
    for (let offset = 0; offset < metadata.size; offset += chunkBytes) {
      held();
      const length = Math.min(chunkBytes, metadata.size - offset),
        object = await store.get(metadata.key, {
          range: { offset, length },
          onlyIf: { etagMatches: metadata.source.etag },
        });
      if (
        !object ||
        typeof (object as R2ObjectBody).arrayBuffer !== "function" ||
        object.version !== metadata.source.version ||
        object.size !== metadata.size
      )
        fail("source_changed");
      const bytes = new Uint8Array(await (object as R2ObjectBody).arrayBuffer());
      if (bytes.length !== length) fail("source_changed");
      held();
      yield bytes;
    }
    const final = await store.head(metadata.key);
    if (!final || canonicalJson(metadataOf(final)) !== canonicalJson(metadata))
      fail("source_changed");
  }
  const reader = { rows, objects, objectBytes };
  async function auditRequiredAssets(
    catalog: TrustedCatalog,
    lease: ExclusiveLease,
  ): Promise<AssetAudit> {
    held();
    await lease.assertHeld();
    await inspect(catalog);
    for (const table of RECOVERY_GUARD_TABLES) {
      if (await db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).first())
        fail("backup_inventory_invalid");
    }
    const result: AssetAudit = {
      requiredReferences: 0,
      optionalReferences: 0,
      missingOptionalReferences: 0,
    };
    async function audit(
      key: string,
      size: number,
      sha256: string,
      required: boolean,
      whole?: ReturnType<typeof createHash>,
    ) {
      if (
        typeof key !== "string" ||
        !key.length ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > LIMITS.objectBytes ||
        typeof sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(sha256)
      )
        fail("invalid_asset_reference");
      if (required) result.requiredReferences++;
      else result.optionalReferences++;
      const head = await files.head(key);
      if (!head) {
        if (required) fail("required_asset_missing");
        result.missingOptionalReferences++;
        return;
      }
      if (head.size !== size) fail("asset_size_mismatch");
      const hash = createHash("sha256");
      for await (const bytes of objectBytes(metadataOf(head), LIMITS.objectChunkBytes, files)) {
        await lease.assertHeld();
        hash.update(bytes);
        whole?.update(bytes);
      }
      if (hash.digest("hex") !== sha256) fail("asset_hash_mismatch");
    }
    for (const table of ["mail_original", "mail_attachment", "drive_version"] as const) {
      let after: string | undefined;
      while (true) {
        held();
        await lease.assertHeld();
        const evidenceColumns =
          table === "mail_original"
            ? ",evidence_object_key,evidence_size,evidence_sha256,evidence_encoding,source_metadata_object_key,source_metadata_size,source_metadata_sha256,snapshot_object_key,snapshot_size,snapshot_sha256"
            : "";
        const statement = db.prepare(
          `SELECT CAST(_rowid_ AS TEXT) AS rid,object_key,size,sha256,state${evidenceColumns} FROM ${q(table)} ${after === undefined ? "" : "WHERE _rowid_>CAST(? AS INTEGER)"} ORDER BY _rowid_ LIMIT 1`,
        );
        const row = await (after === undefined ? statement : statement.bind(after)).first<{
          rid: string;
          object_key: string;
          size: number;
          sha256: string;
          state: string;
          evidence_object_key?: string | null;
          evidence_size?: number | null;
          evidence_sha256?: string | null;
          evidence_encoding?: string | null;
          source_metadata_object_key?: string | null;
          source_metadata_size?: number | null;
          source_metadata_sha256?: string | null;
          snapshot_object_key?: string | null;
          snapshot_size?: number | null;
          snapshot_sha256?: string | null;
        }>();
        if (!row) break;
        after = row.rid;
        const states =
          table === "mail_attachment" ? ["pending", "ready", "deleted"] : ["pending", "ready"];
        if (!states.includes(row.state)) fail("invalid_asset_reference");
        await audit(row.object_key, row.size, row.sha256, row.state === "ready");
        if (table === "mail_original") {
          if (row.evidence_encoding !== null && row.evidence_encoding !== "typed-tree-v1")
            fail("invalid_asset_reference");
          if (
            row.evidence_encoding === "typed-tree-v1" &&
            (!row.snapshot_object_key ||
              (row.evidence_object_key !== null) !== (row.source_metadata_object_key !== null))
          )
            fail("invalid_asset_reference");
          for (const [key, size, sha256, maximum] of [
            [
              row.source_metadata_object_key,
              row.source_metadata_size,
              row.source_metadata_sha256,
              16 * 1024 ** 2,
            ],
            [row.snapshot_object_key, row.snapshot_size, row.snapshot_sha256, 4 * 1024 ** 2],
          ] as const) {
            if ([key, size, sha256].every((value) => value === null)) continue;
            if (
              row.evidence_encoding !== "typed-tree-v1" ||
              key == null ||
              size == null ||
              size > maximum ||
              sha256 == null
            )
              fail("invalid_asset_reference");
            await audit(key, size, sha256, row.state === "ready");
          }
        }
        if (
          table === "mail_original" &&
          [row.evidence_object_key, row.evidence_size, row.evidence_sha256].some(
            (value) => value !== null,
          )
        ) {
          if (
            row.evidence_size == null ||
            row.evidence_size > 8 * 1024 ** 2 ||
            row.evidence_object_key == null ||
            row.evidence_sha256 == null
          )
            fail("invalid_asset_reference");
          await audit(
            row.evidence_object_key,
            row.evidence_size,
            row.evidence_sha256,
            row.state === "ready",
          );
        }
      }
    }
    try {
      await auditOfflineSourcePublications(db, async () => {
        held();
        await lease.assertHeld();
      });
    } catch {
      fail("invalid_asset_reference");
    }
    await auditOfflineMappingVerificationIndexes(
      db,
      async () => {
        held();
        await lease.assertHeld();
      },
      {
        read: async (key, size, sha256) => {
          const head = await files.head(key);
          held();
          await lease.assertHeld();
          if (!head || head.size !== size || size > 1048576) fail("invalid_asset_reference");
          const result = Buffer.alloc(size);
          let offset = 0;
          for await (const bytes of objectBytes(metadataOf(head), LIMITS.objectChunkBytes, files)) {
            held();
            await lease.assertHeld();
            if (offset + bytes.length > size) fail("invalid_asset_reference");
            result.set(bytes, offset);
            offset += bytes.length;
          }
          if (offset !== size || createHash("sha256").update(result).digest("hex") !== sha256)
            fail("invalid_asset_reference");
          return result;
        },
      },
    );
    if (
      await db
        .prepare(
          "SELECT e.id FROM mail_import_entry e LEFT JOIN source_mapping_execution x ON x.id=e.source_mapping_execution_id AND x.organization_id=e.organization_id AND x.publication_id=e.job_id AND x.source_item_id=e.source_item_id WHERE e.source_mapping_execution_id IS NOT NULL AND x.id IS NULL LIMIT 1",
        )
        .first()
    )
      fail("invalid_asset_reference");
    // Execution mechanics remain unloaded for the original resource fixture.
    // A retained cursor is replayed only after the independent review/index audit.
    if (await db.prepare("SELECT id FROM source_mapping_execution LIMIT 1").first()) {
      const { auditOfflineSourceExecutions } = await import("./source-execution.ts");
      const readBounded = async (key: string, maximum: number, sha256: string) => {
        const head = await files.head(key);
        held();
        await lease.assertHeld();
        if (!head) return null;
        if (head.size > maximum) fail("invalid_asset_reference");
        const result = Buffer.alloc(head.size);
        let offset = 0;
        for await (const bytes of objectBytes(metadataOf(head), LIMITS.objectChunkBytes, files)) {
          held();
          await lease.assertHeld();
          if (offset + bytes.length > result.length) fail("invalid_asset_reference");
          result.set(bytes, offset);
          offset += bytes.length;
        }
        if (
          offset !== result.length ||
          createHash("sha256").update(result).digest("hex") !== sha256
        )
          fail("invalid_asset_reference");
        return result;
      };
      await auditOfflineSourceExecutions(
        db,
        async () => {
          held();
          await lease.assertHeld();
        },
        {
          read: async (key, size, sha256) => {
            const bytes = await readBounded(key, 1048576, sha256);
            if (!bytes || bytes.length !== size) fail("invalid_asset_reference");
            return bytes;
          },
          readContentAddressed: readBounded,
        },
      );
    }
    let afterSourceEntry: string | undefined;
    while (true) {
      held();
      await lease.assertHeld();
      const statement = db.prepare(
        `SELECT CAST(e._rowid_ AS TEXT) rid,e.*,j.source_journal_id,j.source job_source,s.root,i.id matched_item,i.ordinal item_ordinal,i.source_key item_key,i.sha256 item_hash,i.state item_state,i.preview item_preview FROM mail_import_entry e LEFT JOIN mail_import_job j ON j.id=e.job_id AND j.organization_id=e.organization_id LEFT JOIN mail_source_job s ON s.id=j.source_journal_id AND s.organization_id=e.organization_id LEFT JOIN mail_source_item i ON i.id=e.source_item_id AND i.job_id=j.source_journal_id AND i.organization_id=e.organization_id WHERE (e.protocol_version=3 OR e.source_item_id IS NOT NULL OR j.source_journal_id IS NOT NULL) ${afterSourceEntry === undefined ? "" : "AND e._rowid_>CAST(? AS INTEGER)"} ORDER BY e._rowid_ LIMIT 1`,
      );
      const row = await (
        afterSourceEntry === undefined ? statement : statement.bind(afterSourceEntry)
      ).first<{
        rid: string;
        id: string;
        job_id: string;
        organization_id: string;
        source_journal_id: string | null;
        job_source: string;
        root: string;
        protocol_version: number;
        source_record_id: string | null;
        source_item_id: string | null;
        source_mapping_execution_id: string | null;
        source_ordinal: number | null;
        source_fingerprint: string | null;
        source_key: string;
        sha256: string;
        metadata: string;
        source_snapshot_verified: number;
        source_metadata_verified: number;
        source_spam_verdict: string;
        state: string;
        matched_item: string | null;
        item_ordinal: number;
        item_key: string;
        item_hash: string;
        item_state: string;
        item_preview: string;
      }>();
      if (!row) break;
      afterSourceEntry = row.rid;
      if (
        row.protocol_version !== 3 ||
        !row.source_journal_id ||
        !row.matched_item ||
        row.item_state !== "verified" ||
        row.source_record_id !== row.matched_item ||
        row.source_ordinal !== row.item_ordinal ||
        row.source_key !== row.item_key ||
        row.source_fingerprint !== row.item_hash ||
        ![0, 1].includes(row.source_metadata_verified) ||
        ![0, 1].includes(row.source_snapshot_verified) ||
        !["unknown", "spam"].includes(row.source_spam_verdict) ||
        (row.source_snapshot_verified === 1 && row.source_metadata_verified !== 1) ||
        (row.source_spam_verdict === "spam" && row.source_metadata_verified !== 1) ||
        (["imported", "duplicate"].includes(row.state) &&
          (row.source_metadata_verified !== 1 || row.source_snapshot_verified !== 1)) ||
        row.metadata.length > 16384 ||
        row.item_preview.length > 8192
      )
        fail("invalid_asset_reference");
      let metadata: {
          format?: unknown;
          sourceItemId?: unknown;
          ordinal?: unknown;
          fingerprint?: unknown;
          id?: unknown;
          normalized?: { size?: unknown; sha256?: unknown };
        },
        preview: { issue?: unknown };
      try {
        metadata = JSON.parse(row.metadata);
        preview = JSON.parse(row.item_preview);
      } catch {
        fail("invalid_asset_reference");
      }
      if (
        !metadata ||
        (row.source_mapping_execution_id === null
          ? metadata.format !== "senlo-source-message-v2"
          : metadata.format !== "senlo-source-message-v3") ||
        metadata.sourceItemId !== row.matched_item ||
        metadata.ordinal !== row.item_ordinal ||
        metadata.fingerprint !== row.item_hash ||
        metadata.id !== row.sha256 ||
        preview?.issue !== null
      )
        fail("invalid_asset_reference");
      const object = await db
        .prepare(
          "SELECT size,sha256,state FROM mail_import_object WHERE entry_id=? AND organization_id=? AND role='source-normalized' AND source_id='' LIMIT 1",
        )
        .bind(row.id, row.organization_id)
        .first<{ size: number; sha256: string; state: string }>();
      if (
        (row.source_snapshot_verified === 1 && !object) ||
        (object &&
          (object.size !== metadata.normalized?.size ||
            object.sha256 !== metadata.normalized?.sha256 ||
            (row.source_snapshot_verified === 1 && object.state !== "ready")))
      )
        fail("invalid_asset_reference");
    }
    let afterObject: string | undefined;
    while (true) {
      held();
      await lease.assertHeld();
      const statement = db.prepare(
        `SELECT CAST(o._rowid_ AS TEXT) rid,o.id,o.organization_id,o.role,o.size,o.sha256,o.chunks,o.received_mask,o.state,o.current_attempt_id,e.id matched_entry,e.protocol_version FROM mail_import_object o LEFT JOIN mail_import_entry e ON e.id=o.entry_id AND e.organization_id=o.organization_id ${afterObject === undefined ? "" : "WHERE o._rowid_>CAST(? AS INTEGER)"} ORDER BY o._rowid_ LIMIT 1`,
      );
      const row = await (
        afterObject === undefined ? statement : statement.bind(afterObject)
      ).first<{
        rid: string;
        id: string;
        organization_id: string;
        current_attempt_id: string | null;
        matched_entry: string | null;
        protocol_version: number;
        role: string;
        size: number;
        sha256: string;
        chunks: string;
        received_mask: number;
        state: string;
      }>();
      if (!row) break;
      afterObject = row.rid;
      if (!row.matched_entry || (row.role === "source-normalized" && row.protocol_version !== 3))
        fail("invalid_asset_reference");
      if (row.current_attempt_id !== null) {
        const attempt = await db
          .prepare(
            "SELECT state,etag,version FROM mail_import_object_attempt WHERE id=? AND object_id=? AND organization_id=?",
          )
          .bind(row.current_attempt_id, row.id, row.organization_id)
          .first<{ state: string; etag: string | null; version: string | null }>();
        if (
          !attempt ||
          (row.state === "ready" &&
            (attempt.state !== "ready" || !attempt.etag || !attempt.version))
        )
          fail("invalid_asset_reference");
      } else if (row.state === "ready" || row.state === "sealing") fail("invalid_asset_reference");
      const maximum =
        row.role === "descriptor"
          ? 4 * 1024 ** 2
          : row.role === "evidence" || row.role === "source-normalized"
            ? 8 * 1024 ** 2
            : row.role === "attachment-index"
              ? 1024 ** 2
              : row.role === "attachment-metadata"
                ? 16 * 1024
                : row.role === "source-metadata"
                  ? 16 * 1024 ** 2
                  : ["mime", "attachment"].includes(row.role)
                    ? 32 * 1024 ** 2
                    : -1;
      if (
        !Number.isSafeInteger(row.size) ||
        row.size < 0 ||
        row.size > maximum ||
        !/^[a-f0-9]{64}$/.test(row.sha256) ||
        typeof row.chunks !== "string" ||
        Buffer.byteLength(row.chunks) > 16 * 1024 ||
        !["uploading", "sealing", "ready", "failed"].includes(row.state)
      )
        fail("invalid_asset_reference");
      let chunks: { size: number; sha256: string }[];
      try {
        chunks = JSON.parse(row.chunks) as typeof chunks;
      } catch {
        fail("invalid_asset_reference");
      }
      if (
        !Array.isArray(chunks) ||
        chunks.length !== Math.ceil(row.size / 1024 ** 2) ||
        !Number.isSafeInteger(row.received_mask) ||
        row.received_mask < 0 ||
        row.received_mask > 2 ** chunks.length - 1 ||
        (row.state === "ready" && row.received_mask !== 2 ** chunks.length - 1)
      )
        fail("invalid_asset_reference");
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        if (
          !chunk ||
          chunk.size !== Math.min(1024 ** 2, row.size - i * 1024 ** 2) ||
          typeof chunk.sha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(chunk.sha256)
        )
          fail("invalid_asset_reference");
        await audit(
          `mail-import-v2/chunks/${row.id}/${i + 1}`,
          chunk.size,
          chunk.sha256,
          Math.floor(row.received_mask / 2 ** i) % 2 === 1,
        );
      }
    }
    let afterAttempt: string | undefined;
    while (true) {
      held();
      await lease.assertHeld();
      const statement = db.prepare(
        `SELECT CAST(a._rowid_ AS TEXT) rid,a.object_key,a.state,o.size,o.sha256,o.id AS matched_object FROM mail_import_object_attempt a LEFT JOIN mail_import_object o ON o.id=a.object_id AND o.organization_id=a.organization_id ${afterAttempt === undefined ? "" : "WHERE a._rowid_>CAST(? AS INTEGER)"} ORDER BY a._rowid_ LIMIT 1`,
      );
      const row = await (
        afterAttempt === undefined ? statement : statement.bind(afterAttempt)
      ).first<{
        rid: string;
        object_key: string;
        size: number;
        sha256: string;
        state: string;
        matched_object: string | null;
      }>();
      if (!row) break;
      afterAttempt = row.rid;
      if (
        row.matched_object === null ||
        !["sealing", "ready", "failed", "unknown"].includes(row.state)
      )
        fail("invalid_asset_reference");
      await audit(row.object_key, row.size, row.sha256, row.state === "ready");
    }
    let afterSource: string | undefined;
    while (true) {
      held();
      await lease.assertHeld();
      const statement = db.prepare(
        `SELECT CAST(f._rowid_ AS TEXT) rid,f.*,j.id matched_job,b.id matched_box FROM mail_source_file f LEFT JOIN mail_source_job j ON j.id=f.job_id AND j.organization_id=f.organization_id LEFT JOIN mailbox b ON b.id=j.mailbox_id AND b.organization_id=j.organization_id ${afterSource === undefined ? "" : "WHERE f._rowid_>CAST(? AS INTEGER)"} ORDER BY f._rowid_ LIMIT 1`,
      );
      const file = await (
        afterSource === undefined ? statement : statement.bind(afterSource)
      ).first<{
        rid: string;
        id: string;
        organization_id: string;
        size: number;
        sha256: string;
        chunks: number;
        state: string;
        verified_chunks: number;
        hash_state: string | null;
        reason: string | null;
        matched_job: string | null;
        matched_box: string | null;
      }>();
      if (!file) break;
      afterSource = file.rid;
      if (
        !file.matched_job ||
        !file.matched_box ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        file.size > 8 * 1024 ** 4 ||
        file.chunks !== Math.ceil(file.size / 1024 ** 2) ||
        !/^[a-f0-9]{64}$/.test(file.sha256) ||
        !["uploading", "verifying", "verified", "failed"].includes(file.state) ||
        !Number.isSafeInteger(file.verified_chunks) ||
        file.verified_chunks < 0 ||
        file.verified_chunks > file.chunks ||
        ((file.state === "verified" || file.state === "failed") &&
          file.verified_chunks !== file.chunks) ||
        (file.state === "failed" ? file.reason !== "hash_mismatch" : file.reason !== null)
      )
        fail("invalid_asset_reference");
      if (file.hash_state !== null) {
        if (file.hash_state.length > 1024) fail("invalid_asset_reference");
        let saved: { format?: unknown; bytes?: unknown; words?: unknown };
        try {
          saved = JSON.parse(file.hash_state);
        } catch {
          fail("invalid_asset_reference");
        }
        if (
          !saved ||
          saved.format !== "noble-sha256-2.4.0-block-v1" ||
          saved.bytes !== file.verified_chunks * 1024 ** 2 ||
          !Array.isArray(saved.words) ||
          saved.words.length !== 8 ||
          saved.words.some((word) => !Number.isInteger(word) || word < 0 || word > 0xffffffff)
        )
          fail("invalid_asset_reference");
      } else if (file.state === "verifying" && file.verified_chunks > 0)
        fail("invalid_asset_reference");
      const whole = file.state === "verified" ? createHash("sha256") : undefined;
      let afterPart = -1,
        seen = 0;
      while (true) {
        const part = await db
          .prepare(
            "SELECT id,part_index,chunks,received_mask FROM mail_source_part WHERE file_id=? AND organization_id=? AND part_index>? ORDER BY part_index LIMIT 1",
          )
          .bind(file.id, file.organization_id, afterPart)
          .first<{ id: string; part_index: number; chunks: string; received_mask: number }>();
        if (!part) break;
        afterPart = part.part_index;
        const start = part.part_index * 32;
        if (
          !Number.isSafeInteger(part.part_index) ||
          part.part_index < 0 ||
          start >= file.chunks ||
          part.chunks.length > 16384
        )
          fail("invalid_asset_reference");
        let chunks: { size: number; sha256: string }[];
        try {
          chunks = JSON.parse(part.chunks);
        } catch {
          fail("invalid_asset_reference");
        }
        if (
          !Array.isArray(chunks) ||
          chunks.length !== Math.min(32, file.chunks - start) ||
          !Number.isSafeInteger(part.received_mask) ||
          part.received_mask < 0 ||
          part.received_mask > 2 ** chunks.length - 1 ||
          (whole && (part.part_index !== seen || part.received_mask !== 2 ** chunks.length - 1))
        )
          fail("invalid_asset_reference");
        for (const [index, chunk] of chunks.entries()) {
          if (
            !chunk ||
            chunk.size !== Math.min(1024 ** 2, file.size - (start + index) * 1024 ** 2) ||
            typeof chunk.sha256 !== "string" ||
            !/^[a-f0-9]{64}$/.test(chunk.sha256)
          )
            fail("invalid_asset_reference");
          await audit(
            `mail-source/${part.id}/${index}`,
            chunk.size,
            chunk.sha256,
            Math.floor(part.received_mask / 2 ** index) % 2 === 1,
            whole,
          );
        }
        seen++;
      }
      if (whole && (seen !== Math.ceil(file.chunks / 32) || whole.digest("hex") !== file.sha256))
        fail("asset_hash_mismatch");
    }
    if (
      await db
        .prepare(
          "SELECT p.id FROM mail_source_part p LEFT JOIN mail_source_file f ON f.id=p.file_id AND f.organization_id=p.organization_id WHERE f.id IS NULL OR p.part_index<0 LIMIT 1",
        )
        .first()
    )
      fail("invalid_asset_reference");
    let afterItem: string | undefined;
    while (true) {
      held();
      await lease.assertHeld();
      const statement = db.prepare(
        `SELECT CAST(i._rowid_ AS TEXT) rid,i.*,j.id matched_job,j.state job_state,s.id matched_source,m.id matched_metadata FROM mail_source_item i LEFT JOIN mail_source_job j ON j.id=i.job_id AND j.organization_id=i.organization_id LEFT JOIN mail_source_file s ON s.id=i.source_file_id AND s.job_id=i.job_id AND s.organization_id=i.organization_id AND s.state='verified' LEFT JOIN mail_source_file m ON m.id=i.metadata_file_id AND m.job_id=i.job_id AND m.organization_id=i.organization_id AND m.state='verified' ${afterItem === undefined ? "" : "WHERE i._rowid_>CAST(? AS INTEGER)"} ORDER BY i._rowid_ LIMIT 1`,
      );
      const item = await (afterItem === undefined ? statement : statement.bind(afterItem)).first<{
        rid: string;
        id: string;
        size: number;
        sha256: string;
        source_key: string;
        ordinal: number;
        chunks: string;
        received_mask: number;
        state: string;
        preview: string | null;
        source_file_id: string | null;
        metadata_file_id: string | null;
        matched_source: string | null;
        matched_metadata: string | null;
        matched_job: string | null;
        job_state: string;
      }>();
      if (!item) break;
      afterItem = item.rid;
      if (
        !item.matched_job ||
        item.job_state !== "source_verified" ||
        !Number.isSafeInteger(item.size) ||
        item.size < 1 ||
        item.size > 8 * 1024 ** 2 ||
        !Number.isSafeInteger(item.ordinal) ||
        item.ordinal < 0 ||
        item.ordinal >= 1_000_000 ||
        !/^[a-f0-9]{64}$/.test(item.sha256) ||
        !/^[a-f0-9]{64}$/.test(item.source_key) ||
        item.chunks.length > 4096 ||
        !["staging", "verified"].includes(item.state) ||
        (item.source_file_id !== null && !item.matched_source) ||
        (item.metadata_file_id !== null && !item.matched_metadata)
      )
        fail("invalid_asset_reference");
      let chunks: { size: number; sha256: string }[];
      try {
        chunks = JSON.parse(item.chunks);
      } catch {
        fail("invalid_asset_reference");
      }
      if (
        !Array.isArray(chunks) ||
        chunks.length !== Math.ceil(item.size / 1024 ** 2) ||
        chunks.length > 8 ||
        !Number.isSafeInteger(item.received_mask) ||
        item.received_mask < 0 ||
        item.received_mask > 2 ** chunks.length - 1 ||
        (item.state === "verified"
          ? item.received_mask !== 2 ** chunks.length - 1 ||
            !item.preview ||
            (!item.matched_source && !item.matched_metadata)
          : item.preview !== null || item.source_file_id !== null || item.metadata_file_id !== null)
      )
        fail("invalid_asset_reference");
      if (item.state === "verified") {
        let preview: {
          filename?: unknown;
          filenameShortened?: unknown;
          issue?: unknown;
          receivedAt?: unknown;
        };
        try {
          if (item.preview!.length > 8192) fail("invalid_asset_reference");
          preview = JSON.parse(item.preview!);
        } catch {
          fail("invalid_asset_reference");
        }
        if (
          !preview ||
          typeof preview.filename !== "string" ||
          preview.filename.length > 500 ||
          typeof preview.filenameShortened !== "boolean" ||
          (preview.issue !== null &&
            ![
              "missing_content",
              "encrypted_source",
              "unsupported_format",
              "invalid_metadata",
              "too_large",
            ].includes(String(preview.issue))) ||
          (preview.receivedAt !== null && typeof preview.receivedAt !== "string")
        )
          fail("invalid_asset_reference");
      }
      const whole = item.state === "verified" ? createHash("sha256") : undefined;
      for (const [index, chunk] of chunks.entries()) {
        if (
          !chunk ||
          chunk.size !== Math.min(1024 ** 2, item.size - index * 1024 ** 2) ||
          typeof chunk.sha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(chunk.sha256)
        )
          fail("invalid_asset_reference");
        await audit(
          `mail-source-item/${item.id}/${index}`,
          chunk.size,
          chunk.sha256,
          Math.floor(item.received_mask / 2 ** index) % 2 === 1,
          whole,
        );
      }
      if (whole && whole.digest("hex") !== item.sha256) fail("asset_hash_mismatch");
    }
    return result;
  }
  async function insertRows(tableInput: TrustedTable, input: readonly RowRecord[]) {
    held("target");
    if (state !== "ready") fail("target_not_ready");
    const table = ownedTable(tableInput);
    if (input.length > LIMITS.restoreBatchRows) fail("unsupported_bound");
    let bytes = 0;
    const statements = input.map((record) => {
      const row = rowRecordSchema.parse(record);
      if (
        isRecoveryGuardTableName(table.name) ||
        row.table !== table.name ||
        row.cells.length !== table.columns.length
      )
        fail("invalid_row_shape");
      const size = encodedRowBytes(row);
      bytes += size;
      const bindings: unknown[] = [row.rowid];
      const expressions = ["CAST(? AS INTEGER)"];
      for (const cell of row.cells) {
        switch (cell.type) {
          case "null":
            expressions.push("?");
            bindings.push(null);
            break;
          case "integer":
            expressions.push("CAST(? AS INTEGER)");
            bindings.push(cell.decimal);
            break;
          case "real": {
            const value = Buffer.from(cell.ieee754le, "hex").readDoubleLE();
            if (!Number.isFinite(value)) {
              expressions.push(value > 0 ? "CAST(? AS REAL)" : "CAST(? AS REAL)");
              bindings.push(value > 0 ? "1e999" : "-1e999");
            } else {
              expressions.push("CAST(? AS REAL)");
              bindings.push(value);
            }
            break;
          }
          case "text":
            expressions.push("CAST(? AS TEXT)");
            bindings.push(new Uint8Array(Buffer.from(cell.bytesBase64, "base64")));
            break;
          case "blob":
            expressions.push("?");
            bindings.push(new Uint8Array(Buffer.from(cell.bytesBase64, "base64")));
        }
      }
      const sql = `INSERT INTO ${q(table.name)} (${["_rowid_", ...table.columns].map(q).join(",")}) VALUES (${expressions.join(",")})`;
      if (bindings.length > 100 || Buffer.byteLength(sql) >= LIMITS.sqlStatementUtf8Bytes)
        fail("unsupported_bound");
      return db.prepare(sql).bind(...bindings);
    });
    if (bytes > LIMITS.restoreBatchBytes && (input.length !== 1 || bytes > LIMITS.encodedRowBytes))
      fail("unsupported_bound");
    if (statements.length) await db.batch(statements);
  }
  async function putObject(metadataInput: ObjectMetadata, chunks: AsyncIterable<Uint8Array>) {
    held("target");
    if (state !== "ready") fail("target_not_ready");
    const metadata = objectMetadataSchema.parse(metadataInput);
    if (await bucket.head(metadata.key)) fail("duplicate_target_object");
    const httpMetadata = {
      ...metadata.http,
      cacheExpiry: metadata.http.cacheExpiry ? new Date(metadata.http.cacheExpiry) : undefined,
    };
    const upload = await bucket.createMultipartUpload(metadata.key, {
      httpMetadata,
      customMetadata: metadata.custom,
      storageClass: metadata.storageClass,
    });
    const parts: R2UploadedPart[] = [];
    const partBytes = 5 * 1024 * 1024;
    let pending: Buffer | undefined,
      used = 0,
      total = 0;
    try {
      for await (const chunk of chunks) {
        held("target");
        if (chunk.length > LIMITS.objectChunkBytes || total + chunk.length > metadata.size)
          fail("unsupported_bound");
        total += chunk.length;
        let offset = 0;
        while (offset < chunk.length) {
          pending ??= Buffer.alloc(partBytes);
          const count = Math.min(partBytes - used, chunk.length - offset);
          pending.set(chunk.subarray(offset, offset + count), used);
          used += count;
          offset += count;
          if (used === partBytes) {
            parts.push(await upload.uploadPart(parts.length + 1, pending));
            pending = undefined;
            used = 0;
            await releaseTransientMemory();
          }
        }
      }
      if (total !== metadata.size) fail("object_size_mismatch");
      held("target");
      if (used || !parts.length) {
        // Miniflare copies views to an exact-size ArrayBuffer before RPC.
        // Release our 5 MiB staging buffer before that serialization begins.
        const tail = new Uint8Array(used);
        if (pending) tail.set(pending.subarray(0, used));
        pending = undefined;
        await releaseTransientMemory();
        held("target");
        parts.push(await upload.uploadPart(parts.length + 1, tail));
      }
      const object = await upload.complete(parts);
      if (canonicalJson(restorable(metadataOf(object))) !== canonicalJson(restorable(metadata)))
        fail("object_metadata_mismatch");
    } catch (error) {
      await upload.abort().catch(() => {});
      throw error;
    }
  }
  const source: SourcePort = {
    lock: (attestation) => lock("source", attestation),
    inspect,
    rows,
    objects,
    objectBytes,
    auditRequiredAssets,
  };
  const target: RestoreTargetPort = {
    lockAndAssertEmpty: async (attestation) => {
      const lease = await lock("target", attestation);
      try {
        await empty();
        return lease;
      } catch (error) {
        await lease.close();
        throw error;
      }
    },
    migrateTrusted: async (catalog) => {
      held("target");
      await migrate(catalog);
    },
    assertNoApplicationRowsOrObjects: async (catalog) => {
      held("target");
      await inspect(catalog);
      await empty();
    },
    insertRows,
    putObject,
    foreignKeyCheck: async () => {
      held("target");
      if ((await db.prepare("PRAGMA foreign_key_check").all()).results.length)
        fail("restore_foreign_key_mismatch");
      // Mail triggers rebuilt the derived search index; it must match every restored row.
      try {
        await db
          .prepare("INSERT INTO mail_search(mail_search, rank) VALUES ('integrity-check', 1)")
          .run();
      } catch {
        fail("restore_mismatch");
      }
    },
    inventory: async (catalog) => {
      held("target");
      await inspect(catalog);
      const { sourceEvidenceSha256: _, ...inventory } = await scanInventory(reader, catalog);
      return inventory;
    },
    auditRequiredAssets,
    markVerified: async (inventory, assets) => {
      held("target");
      state = "verified";
      verified = { inventory: { ...inventory }, assets: { ...assets } };
    },
    markFailedClosed: async (code) => {
      if (state === "disposed") fail("lease_lost");
      state = "failed";
      failure = code;
      active = undefined;
    },
  };
  const lockVerified = async (attestation: unknown): Promise<ExclusiveLease> => {
    usable();
    if (hosted) fail("hosted_source_only");
    if (active || mutating) fail("lease_unavailable");
    if (state !== "verified" && state !== "reopened") fail("recovery_required");
    if (canonicalJson(attestation) !== canonicalJson(targetAttestation)) fail("recovery_required");
    const token = Symbol();
    active = { token, role: "verified" };
    return {
      assertHeld: async () => {
        held("verified");
        if (active?.token !== token) fail("lease_lost");
      },
      close: async () => {
        if (active?.token === token) active = undefined;
      },
    };
  };
  const receiptText = (value: unknown, type: unknown) => {
    if (type !== "text" || typeof value !== "string" || value.length > 1024)
      fail("receipt_unverifiable");
    return value as string;
  };
  const verifiedTarget: VerifiedTargetPort = {
    lockVerified,
    inspectVerified: async (catalog) => {
      held("verified");
      assertBuildIdentity(options.identity, catalog.identity);
      const observed = await describeD1(db);
      assertObservedD1Schema(catalog, observed, profile, await history());
      // A reopened process re-derives the fingerprint; the caller compares it
      // with the sealed attestation instead of trusting earlier memory.
      const fingerprint = sha256(canonicalJson(observed));
      if (schemaFingerprint !== undefined && schemaFingerprint !== fingerprint)
        fail("identity_mismatch");
      schemaFingerprint = fingerprint;
      catalogHeld = catalog;
      return { identity: { ...options.identity }, schemaSha256: fingerprint };
    },
    reader,
    auditRequiredAssets: async (catalog, lease) => {
      held("verified");
      return auditRequiredAssets(catalog, lease);
    },
    readyReceipts: async (lease, after, limit) => {
      held("verified");
      await lease.assertHeld();
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIMITS.sourcePageRows)
        fail("unsupported_bound");
      const rows = await db
        .prepare(
          `SELECT CAST(a._rowid_ AS TEXT) AS rid,a.id,a.organization_id,a.object_id,a.object_key,a.etag,a.version,typeof(a.etag) AS te,typeof(a.version) AS tv,o.size,o.sha256,o.state AS object_state FROM mail_import_object_attempt a LEFT JOIN mail_import_object o ON o.id=a.object_id AND o.organization_id=a.organization_id WHERE a.state='ready' AND a.etag IS NOT NULL AND a.version IS NOT NULL${after === undefined ? "" : " AND a._rowid_>CAST(? AS INTEGER)"} ORDER BY a._rowid_ LIMIT ?`,
        )
        .bind(...(after === undefined ? [limit] : [after, limit]))
        .all<Record<string, unknown>>();
      return rows.results.map((row): ReceiptRow => ({
        rowid: String(row.rid),
        id: receiptText(row.id, "text"),
        organizationId: receiptText(row.organization_id, "text"),
        objectId: receiptText(row.object_id, "text"),
        objectKey: receiptText(row.object_key, "text"),
        etag: receiptText(row.etag, row.te),
        version: receiptText(row.version, row.tv),
        objectSize: typeof row.size === "number" ? row.size : null,
        objectSha256: typeof row.sha256 === "string" ? row.sha256 : null,
        objectState: typeof row.object_state === "string" ? row.object_state : null,
      }));
    },
    objectReceipt: async (lease, key) => {
      held("verified");
      await lease.assertHeld();
      const head = await files.head(key);
      if (!head) return null;
      if (head.size > LIMITS.objectBytes) fail("unsupported_bound");
      const hash = createHash("sha256");
      for (let offset = 0; offset < head.size; offset += LIMITS.objectChunkBytes) {
        held("verified");
        const length = Math.min(LIMITS.objectChunkBytes, head.size - offset),
          object = await files.get(key, {
            range: { offset, length },
            onlyIf: { etagMatches: head.etag },
          });
        if (
          !object ||
          typeof (object as R2ObjectBody).arrayBuffer !== "function" ||
          object.version !== head.version
        )
          fail("source_changed");
        const bytes = new Uint8Array(await (object as R2ObjectBody).arrayBuffer());
        if (bytes.length !== length) fail("source_changed");
        hash.update(bytes);
      }
      return {
        size: head.size,
        etag: head.etag,
        version: head.version,
        sha256: hash.digest("hex"),
      };
    },
    replaceReceipts: async (lease, entries) => {
      held("verified");
      await lease.assertHeld();
      if (!entries.length || entries.length > 32) fail("unsupported_bound");
      // Each row moves only from its reviewed `from` receipt (or is already at
      // `to` after a restart); anything else is a concurrent change.
      const results = await db.batch(
        entries.map((entry) =>
          db
            .prepare(
              "UPDATE mail_import_object_attempt SET etag=?,version=? WHERE id=? AND organization_id=? AND state='ready' AND ((etag=? AND version=?) OR (etag=? AND version=?)) RETURNING id",
            )
            .bind(
              entry.to.etag,
              entry.to.version,
              entry.id,
              entry.organizationId,
              entry.from.etag,
              entry.from.version,
              entry.to.etag,
              entry.to.version,
            ),
        ),
      );
      if (results.some((result) => result.results.length !== 1)) fail("receipt_changed");
    },
  };
  const mutable = () => {
    usable();
    if (
      active ||
      !mutating ||
      ["verified", "reopened", "security-repairing", "security-repaired"].includes(state)
    )
      fail("offline_writer_locked");
  };
  const pending = new Set<Promise<unknown>>();
  const wrapped = new WeakMap<object, object>();
  const ports = new Set([
    "prepare",
    "bind",
    "run",
    "batch",
    "exec",
    "put",
    "delete",
    "createMultipartUpload",
    "uploadPart",
    "complete",
    "abort",
  ]);
  const wrap = <T extends object>(port: T): T => {
    const existing = wrapped.get(port);
    if (existing) return existing as T;
    const proxy = new Proxy(port, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          mutable();
          const protect = (result: unknown): unknown => {
            if (
              result &&
              typeof result === "object" &&
              [...ports].some((method) => typeof Reflect.get(result, method) === "function")
            )
              return wrap(result);
            return result;
          };
          const result = value.apply(target, args);
          if (result && typeof result === "object" && typeof result.then === "function") {
            const tracked = Promise.resolve(result).then(protect);
            pending.add(tracked);
            void tracked.then(
              () => pending.delete(tracked),
              () => pending.delete(tracked),
            );
            return tracked;
          }
          return protect(result);
        };
      },
    });
    wrapped.set(port, proxy);
    return proxy;
  };
  return {
    source,
    target,
    sourceAttestation,
    targetAttestation,
    verifiedTarget,
    initialize: async (catalog) => {
      usable();
      if (active || mutating) fail("lease_unavailable");
      if (state !== "empty" || initialized) fail("target_not_empty");
      if (hosted) {
        // Never migrate a hosted database: pin what the trusted catalog accepts.
        assertBuildIdentity(options.identity, catalog.identity);
        const observed = await describeD1(db);
        assertObservedD1Schema(catalog, observed, profile, await history());
        schemaFingerprint = sha256(canonicalJson(observed));
        catalogHeld = catalog;
        initialized = true;
        state = "ready";
        return;
      }
      mutating = true;
      try {
        await migrate(catalog);
      } catch (error) {
        state = "failed";
        failure = "identity_mismatch";
        throw error;
      } finally {
        mutating = false;
      }
    },
    mutateOffline: async (callback) => {
      usable();
      if (hosted) fail("hosted_source_only");
      if (
        active ||
        mutating ||
        ["verified", "reopened", "security-repairing", "security-repaired"].includes(state)
      )
        fail("offline_writer_locked");
      mutating = true;
      try {
        return await callback(wrap(db), wrap(bucket));
      } finally {
        while (pending.size) await Promise.allSettled(pending);
        mutating = false;
      }
    },
    repairAccountSecurity: async (input) => {
      usable();
      if (hosted) fail("hosted_source_only");
      // A self-declared reopened target is not a raw-verification receipt.
      // Sealed restart/rebinding proof never grants factor/environment repair
      // authority; require the completed raw verification held by this process.
      if (active || mutating || state !== "verified" || !verified) fail("recovery_required");
      const token = Symbol();
      active = { token, role: "security" };
      mutating = true;
      state = "security-repairing";
      try {
        const receipt = await repairRestoredAccountSecurity(db, input);
        if (active?.token !== token) fail("lease_lost");
        securityRepair = Object.freeze(receipt);
        state = "security-repaired";
        return securityRepair;
      } catch {
        state = "failed";
        failure = "recovery_required";
        throw new Error("security_repair_failed");
      } finally {
        if (active?.token === token) active = undefined;
        mutating = false;
      }
    },
    status: () => ({
      state,
      locked: Boolean(active),
      failure,
      verified,
      ...(securityRepair ? { securityRepair } : {}),
    }),
    dispose: async () => {
      state = "disposed";
      active = undefined;
      await mf?.dispose();
    },
  };
}
