/** Node-only trusted schema catalog. Not a storage adapter.
 * Never execute schema/SQL supplied by an archive. This module materializes
 * only this checkout's reviewed migrations in ephemeral Node SQLite.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import * as definitions from "../../src/worker/db/schema/index.ts";
import {
  assertRecoverySchemaObjects,
  reviewedRecoveryGuardTable,
  reviewedIntegrationLayoutTable,
} from "./schema-policy.ts";

import {
  TABLES,
  isRecoveryGuardTableName,
  TABLE_ORDER,
  DEV_CAPTURE_TABLES,
  ENGINE_TABLES,
  MIGRATION_TABLE,
  DERIVED_INDEX_TABLES,
} from "./catalog-contract.ts";
import type {
  BuildIdentity,
  TrustedIndex,
  TrustedTable,
  SchemaObject,
  ObservedTable,
  ObservedSchema,
  TrustedCatalog,
  StorageProfile,
  TableClassification,
} from "./catalog-contract.ts";
export * from "./catalog-contract.ts";

const applicationNames = new Set<string>(TABLES);
const derivedNames = new Set<string>(DERIVED_INDEX_TABLES);

function fail(message: string): never {
  throw new Error(message);
}
export const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map(
      (key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`,
    )
    .join(",")}}`;
}
export function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}
const same = (a: unknown, b: unknown, message: string) => {
  if (canonicalJson(a) !== canonicalJson(b)) fail(message);
};
export function classifyObservedTable(name: string): TableClassification {
  if (applicationNames.has(name)) return "application";
  if (name === MIGRATION_TABLE) return "migration-history";
  if ((DEV_CAPTURE_TABLES as readonly string[]).includes(name)) return "development-capture";
  if (derivedNames.has(name)) return "derived-index";
  if ((ENGINE_TABLES as readonly string[]).includes(name)) return "engine";
  return fail(`Unrecognized database table: ${name}.`);
}

/** This describes the trusted ephemeral reference, not a future D1 adapter.
 * Future adapters must produce these structures without ORM transformations.
 */
export function describeNodeReference(db: DatabaseSync): ObservedSchema {
  const objects = db
    .prepare(
      "SELECT type, name, tbl_name AS 'table', sql FROM sqlite_schema WHERE type IN ('table','index','view','trigger') ORDER BY type, name",
    )
    .all() as unknown as SchemaObject[];
  const tables = objects
    .filter((object) => object.type === "table")
    .map((object): ObservedTable => {
      const name = object.name,
        q = quoteIdentifier(name);
      // FTS5 owns these shapes; the exact virtual table DDL is the reviewed identity.
      if (derivedNames.has(name))
        return {
          name,
          columns: [],
          columnDefinitions: [],
          foreignKeys: [],
          indexes: [],
          rowid: false,
        };
      const columns = db.prepare(`PRAGMA table_xinfo(${q})`).all() as {
        name: string;
        type: string;
        notnull: number;
        pk: number;
        dflt_value: string | null;
        hidden: number;
      }[];
      const columnDefinitions = columns.map((column) => ({
        name: column.name,
        type: column.type.toLowerCase(),
        notNull: Boolean(column.notnull),
        primaryKey: column.pk,
        defaultSql: column.dflt_value,
        hidden: column.hidden,
      }));
      const rawKeys = db.prepare(`PRAGMA foreign_key_list(${q})`).all() as {
        id: number;
        seq: number;
        table: string;
        from: string;
        to: string;
        on_update: string;
        on_delete: string;
        match: string;
      }[];
      const grouped = new Map<number, typeof rawKeys>();
      for (const key of rawKeys) grouped.set(key.id, [...(grouped.get(key.id) ?? []), key]);
      const foreignKeys = [...grouped.values()]
        .map((group) => {
          const rows = group.sort((a, b) => a.seq - b.seq),
            first = rows[0]!;
          return {
            table: first.table,
            columns: rows.map((row) => row.from),
            referencedColumns: rows.map((row) => row.to),
            onUpdate: first.on_update.toLowerCase(),
            onDelete: first.on_delete.toLowerCase(),
            match: first.match.toLowerCase(),
          };
        })
        .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
      const indexRows = db.prepare(`PRAGMA index_list(${q})`).all() as {
        name: string;
        unique: number;
        origin: string;
        partial: number;
      }[];
      const indexes = indexRows
        .map((index): TrustedIndex => ({
          name: index.name,
          unique: Boolean(index.unique),
          origin: index.origin,
          partial: Boolean(index.partial),
          sql:
            objects.find((candidate) => candidate.type === "index" && candidate.name === index.name)
              ?.sql ?? null,
          columns: (
            db.prepare(`PRAGMA index_xinfo(${quoteIdentifier(index.name)})`).all() as {
              cid: number;
              name: string | null;
              desc: number;
              coll: string | null;
              key: number;
            }[]
          ).map((column) => ({
            cid: column.cid,
            name: column.name,
            descending: Boolean(column.desc),
            collation: column.coll,
            key: Boolean(column.key),
          })),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      let rowid = true;
      try {
        db.prepare(`SELECT _rowid_ FROM ${q} LIMIT 0`).all();
      } catch {
        rowid = false;
      }
      return {
        name,
        columns: columnDefinitions.map((column) => column.name),
        columnDefinitions,
        foreignKeys,
        indexes,
        rowid,
      };
    });
  return { tables, objects };
}

interface SnapshotColumn {
  name: string;
  type: string;
  primaryKey: boolean;
  notNull: boolean;
  default?: unknown;
}
interface SnapshotTable {
  name: string;
  columns: Record<string, SnapshotColumn>;
  foreignKeys: Record<
    string,
    {
      tableTo: string;
      columnsFrom: string[];
      columnsTo: string[];
      onUpdate?: string;
      onDelete?: string;
    }
  >;
  compositePrimaryKeys: Record<string, unknown>;
}
function validateSnapshot(
  snapshot: {
    dialect: string;
    tables: Record<string, SnapshotTable>;
    views: Record<string, unknown>;
  },
  tables: TrustedTable[],
) {
  if (snapshot.dialect !== "sqlite") fail("Only the trusted SQLite schema is supported.");
  same(
    Object.keys(snapshot.tables).sort(),
    [...TABLES],
    "Trusted snapshot application-table inventory changed.",
  );
  if (Object.keys(snapshot.views).length)
    fail("New trusted views require an explicit backup policy.");
  for (const table of tables) {
    const saved = snapshot.tables[table.name]!;
    if (Object.keys(saved.compositePrimaryKeys).length)
      fail("Composite primary keys require an explicit protocol update.");
    const physical = [...table.columnDefinitions]
      .map((column) => ({
        name: column.name,
        type: column.type,
        primaryKey: column.primaryKey === 1,
        notNull: column.notNull,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const declared = Object.values(saved.columns)
      .map((column) => ({
        name: column.name,
        type: column.type.toLowerCase(),
        primaryKey: column.primaryKey,
        notNull: column.notNull,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
    same(physical, declared, `Snapshot columns disagree with migrated ${table.name}.`);
    for (const column of table.columnDefinitions) {
      const savedDefault = saved.columns[column.name]!.default;
      const declaredDefault = savedDefault === undefined ? null : String(savedDefault);
      // SQLite strips one surrounding expression pair from DEFAULT in xinfo.
      // Accept that exact spelling difference only; actual schema hashing below
      // still records the complete trusted DDL/defaults without normalization.
      if (
        declaredDefault !== column.defaultSql &&
        !(column.defaultSql !== null && declaredDefault === `(${column.defaultSql})`)
      )
        fail(`Snapshot default disagrees with migrated ${table.name}.${column.name}.`);
    }
    const references = Object.values(saved.foreignKeys)
      .map((key) => ({
        table: key.tableTo,
        columns: key.columnsFrom,
        referencedColumns: key.columnsTo,
        onUpdate: key.onUpdate ?? "no action",
        onDelete: key.onDelete ?? "no action",
        match: "none",
      }))
      .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
    same(
      table.foreignKeys,
      references,
      `Snapshot foreign keys disagree with migrated ${table.name}.`,
    );
  }
}
function validateDefinitions(tables: TrustedTable[]) {
  const configs = Object.values(definitions)
    .filter((value) => is(value, SQLiteTable))
    .map((table) => getTableConfig(table));
  same(
    configs.map((config) => config.name).sort(),
    [...TABLES],
    "Drizzle definition application-table inventory changed.",
  );
  for (const table of tables) {
    const config = configs.find((candidate) => candidate.name === table.name)!;
    same(
      config.columns
        .map((column) => ({
          name: column.name,
          type: column.getSQLType().toLowerCase(),
          notNull: column.notNull,
          primaryKey: column.primary,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      table.columnDefinitions
        .map((column) => ({
          name: column.name,
          type: column.type,
          notNull: column.notNull,
          primaryKey: column.primaryKey === 1,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      `Drizzle columns disagree with migrated ${table.name}.`,
    );
    const keys = config.foreignKeys
      .map((key) => {
        const reference = key.reference();
        return {
          table: getTableConfig(reference.foreignTable).name,
          columns: reference.columns.map((column) => column.name),
          referencedColumns: reference.foreignColumns.map((column) => column.name),
          onUpdate: key.onUpdate ?? "no action",
          onDelete: key.onDelete ?? "no action",
          match: "none",
        };
      })
      .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
    same(keys, table.foreignKeys, `Drizzle foreign keys disagree with migrated ${table.name}.`);
  }
}

export interface BuildInputs {
  gitCommit: string;
  gitTree: string;
  workerBundleBytes: Uint8Array;
  /** Caller supplies only the reviewed public deployment configuration. */
  nonsecretConfigBytes: Uint8Array;
}
export function loadTrustedCatalog(repositoryRoot: string, build: BuildInputs): TrustedCatalog {
  if (!/^[0-9a-f]{40}$/.test(build.gitCommit) || !/^[0-9a-f]{40}$/.test(build.gitTree))
    fail("Build commit/tree identities must be exact Git SHA-1 identities.");
  const journal = JSON.parse(
    readFileSync(join(repositoryRoot, "drizzle/meta/_journal.json"), "utf8"),
  ) as { entries: { idx: number; tag: string }[] };
  // Both branches already applied distinct files named 0050. Keep those SQL
  // names/bytes immutable; only this reviewed logical slot may differ from its
  // filename prefix. Every other slot retains the original strict convention.
  const convergedIndex = 53,
    convergedTag = "0050_mail_conversation_parent",
    convergedSqlSha256 = "0d09a669171ef0b773e574dc0a054d22ebc7eb9863517d6267aa05ba2cb474e3";
  if (!journal.entries.length) fail("Trusted migration journal is empty.");
  if (journal.entries.length <= convergedIndex)
    fail("Trusted migration journal omits reviewed branch convergence.");
  journal.entries.forEach((entry, index) => {
    if (entry.idx !== index) fail("Trusted migration journal order/names changed.");
    if (index === convergedIndex) {
      if (entry.tag !== convergedTag) fail("Trusted migration journal convergence tag changed.");
      if (
        sha256(readFileSync(join(repositoryRoot, `drizzle/${convergedTag}.sql`))) !==
        convergedSqlSha256
      )
        fail("Trusted migration journal convergence SQL changed.");
    } else if (!new RegExp(`^${String(index).padStart(4, "0")}_[-a-z0-9_]+$`).test(entry.tag)) {
      fail("Trusted migration journal order/names changed.");
    }
  });
  const relativeNames = journal.entries.map((entry) => `drizzle/${entry.tag}.sql`);
  same(
    readdirSync(join(repositoryRoot, "drizzle"))
      .filter((name) => name.endsWith(".sql"))
      .sort(),
    relativeNames.map((name) => basename(name)).sort(),
    "Trusted SQL files disagree with the migration journal.",
  );
  const migrations = relativeNames.map((relativeName) => ({
    relativeName,
    sha256: sha256(readFileSync(join(repositoryRoot, relativeName))),
  }));
  const last = journal.entries.at(-1)!,
    snapshotBytes = readFileSync(
      join(repositoryRoot, `drizzle/meta/${String(last.idx).padStart(4, "0")}_snapshot.json`),
    );
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("PRAGMA foreign_keys=ON");
    for (const migration of migrations)
      db.exec(readFileSync(join(repositoryRoot, migration.relativeName), "utf8"));
    const observed = describeNodeReference(db);
    same(
      observed.tables
        .map((table) => table.name)
        .filter((name) => !derivedNames.has(name))
        .sort(),
      [...TABLES],
      "Trusted migrations changed the application table inventory.",
    );
    const tables = TABLES.map((name): TrustedTable => {
      const table = observed.tables.find((candidate) => candidate.name === name)!;
      const primary = table.columnDefinitions.filter((column) => column.primaryKey > 0);
      if (
        table.columns.length > 99 ||
        primary.length !== 1 ||
        primary[0]!.type !== "text" ||
        !primary[0]!.notNull ||
        !table.rowid ||
        table.columnDefinitions.some(
          (column) =>
            column.hidden || ["rowid", "_rowid_", "oid"].includes(column.name.toLowerCase()),
        )
      )
        fail(`Unsupported raw key/column shape for ${name}.`);
      const insertTemplate = `INSERT INTO ${quoteIdentifier(name)} (${["_rowid_", ...table.columns].map(quoteIdentifier).join(", ")}) VALUES (${["_rowid_", ...table.columns].map(() => "?").join(", ")})`;
      if (Buffer.byteLength(insertTemplate, "utf8") >= 100 * 1024)
        fail(`Trusted insertion SQL exceeds the protocol budget: ${name}.`);
      return {
        ...table,
        name,
        primaryKey: primary[0]!.name,
        rowid: true,
        insertTemplate,
      };
    });
    validateSnapshot(JSON.parse(snapshotBytes.toString("utf8")), tables);
    validateDefinitions(tables);
    const inserted = new Set<string>();
    for (const name of TABLE_ORDER) {
      if (inserted.has(name)) fail("Duplicate trusted restore-order table.");
      for (const key of tables.find((table) => table.name === name)!.foreignKeys)
        if (!inserted.has(key.table))
          fail(`Restore order is not topological: ${name} -> ${key.table}.`);
      inserted.add(name);
    }
    same([...inserted].sort(), [...TABLES], "Restore order omits an application table.");
    const schemaObjects = observed.objects;
    assertRecoverySchemaObjects(schemaObjects);
    const sqliteSchemaSha256 = sha256(
      canonicalJson({ tables: observed.tables, objects: schemaObjects }),
    );
    return {
      identity: {
        gitCommit: build.gitCommit,
        gitTree: build.gitTree,
        workerBundleSha256: sha256(build.workerBundleBytes),
        lockfileSha256: sha256(readFileSync(join(repositoryRoot, "package-lock.json"))),
        schemaSnapshotSha256: sha256(snapshotBytes),
        sqliteSchemaSha256,
        migrationFilesSha256: sha256(canonicalJson(migrations)),
        nonsecretConfigSha256: sha256(build.nonsecretConfigBytes),
      },
      tables,
      insertOrder: TABLE_ORDER,
      migrations,
      engineTables: ENGINE_TABLES,
      engineJournalPolicy: "verify-if-present-never-restore",
      schemaObjects,
      referenceSqliteVersion: String(
        db.prepare("SELECT sqlite_version() AS version").get()!.version,
      ),
    };
  } finally {
    db.close();
  }
}

export interface MigrationHistoryEvidence {
  /** Raw cells from cf's d1_migrations; evidence only, never a restore input. */
  columns: string[];
  rows: unknown[][];
}
export function assertMigrationHistory(
  catalog: TrustedCatalog,
  profile: StorageProfile,
  evidence?: MigrationHistoryEvidence,
) {
  if (profile === "test-helper") {
    if (evidence) fail("test-helper profile requires an absent D1 migration-history table.");
    return;
  }
  if (profile !== "cf-managed" || !evidence)
    fail("cf-managed profile requires migration-history evidence.");
  same(evidence.columns, ["id", "name", "applied_at"], "Unsupported D1 migration-history columns.");
  const names = evidence.rows.map((row) => {
    if (
      row.length !== 3 ||
      !Number.isSafeInteger(row[0]) ||
      typeof row[1] !== "string" ||
      typeof row[2] !== "string"
    )
      fail("Malformed migration-history evidence.");
    return row[1];
  });
  same(
    [...names].sort(),
    catalog.migrations.map((migration) => basename(migration.relativeName)).sort(),
    "Applied migration history does not exactly match trusted migrations.",
  );
  if (new Set(evidence.rows.map((row) => row[0])).size !== evidence.rows.length)
    fail("Duplicate migration-history IDs.");
}

export function assertBuildIdentity(captured: BuildIdentity, trusted: BuildIdentity) {
  for (const key of Object.keys(trusted) as (keyof BuildIdentity)[]) {
    if (captured[key] !== trusted[key]) fail(`Backup build/schema identity mismatch: ${key}.`);
  }
}
export function assertObservedSchema(
  catalog: TrustedCatalog,
  observed: ObservedSchema,
  profile: StorageProfile,
  history?: MigrationHistoryEvidence,
) {
  const classifications = observed.tables.map((table) => ({
    name: table.name,
    kind: classifyObservedTable(table.name),
  }));
  if (new Set(classifications.map((table) => table.name)).size !== classifications.length)
    fail("Duplicate observed table.");
  const app = observed.tables
    .filter((table) => applicationNames.has(table.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const expected = catalog.tables
    .map(({ primaryKey: _primaryKey, insertTemplate: _insertTemplate, ...table }) => table)
    .sort((a, b) => a.name.localeCompare(b.name));
  same(app, expected, "Observed application schema differs from trusted migrated schema.");
  const applicationObjects = observed.objects.filter(
    (object) => applicationNames.has(object.table) || derivedNames.has(object.table),
  );
  // Unknown schema objects cannot hide behind an allowed engine/development table.
  assertRecoverySchemaObjects(observed.objects);
  for (const object of observed.objects) classifyObservedTable(object.table);
  same(
    applicationObjects,
    catalog.schemaObjects,
    "Observed application indexes/DDL differ from trusted migrated schema.",
  );
  if (classifications.some((table) => table.kind === "migration-history") !== Boolean(history))
    fail("Migration-history schema/evidence presence differs.");
  assertMigrationHistory(catalog, profile, history);
  return {
    applicationTables: TABLES,
    excluded: classifications
      .filter((table) => table.kind !== "application")
      .map((table) => ({
        ...table,
        policy:
          table.kind === "migration-history"
            ? "capture-evidence-never-restore"
            : table.kind === "development-capture"
              ? "explicitly-excluded-development-capture"
              : table.kind === "derived-index"
                ? "rebuilt-by-reviewed-triggers"
                : "engine-owned-never-restore",
      })),
  };
}

// Reviewed constrained tables and the FTS5 virtual table keep exact DDL; FTS5 owns shadow DDL.
const exactTableSql = (name: string) =>
  name === "integration_layout" ||
  isRecoveryGuardTableName(name) ||
  name === DERIVED_INDEX_TABLES[0];

/** Compare actual D1 structure rather than requiring Node SQLite's CREATE TABLE
 * spelling. Column defaults, FK actions, index expressions/predicates and the
 * complete named object inventory remain checked. No archive SQL is executed.
 */
export function assertObservedD1Schema(
  catalog: TrustedCatalog,
  observed: ObservedSchema,
  profile: StorageProfile,
  history?: MigrationHistoryEvidence,
) {
  const sql = (value: string | null) => value?.replace(/\r\n/g, "\n").trim() ?? null;
  const normalize = (table: ObservedTable) => ({
    ...table,
    columnDefinitions: table.columnDefinitions.map((column) => ({
      ...column,
      // xinfo strips a surrounding DEFAULT expression pair on some engines.
      defaultSql:
        column.defaultSql?.replace(
          /^\((cast\(unixepoch\('subsecond'\) \* 1000 as integer\))\)$/i,
          "$1",
        ) ?? null,
    })),
    indexes: table.indexes.map((index) => ({ ...index, sql: sql(index.sql) })),
  });
  const normalizedCatalog: TrustedCatalog = {
    ...catalog,
    tables: catalog.tables.map((table) => ({
      ...table,
      ...normalize(table),
      name: table.name,
      rowid: true,
    })),
    // D1's table DDL formatting is not an identity. Reject unexpected SQL
    // constraints conservatively below, while xinfo/FKs/indexes carry shape.
    schemaObjects: catalog.schemaObjects.map((object) => ({
      ...object,
      sql: object.type === "table" && !exactTableSql(object.name) ? null : sql(object.sql),
    })),
  };
  for (const object of observed.objects) {
    if (
      object.type === "table" &&
      applicationNames.has(object.name) &&
      /\b(?:CHECK|GENERATED|WITHOUT\s+ROWID|STRICT)\b/i.test(object.sql ?? "") &&
      !reviewedRecoveryGuardTable(object) &&
      !reviewedIntegrationLayoutTable(object)
    )
      fail("Unreviewed D1 table constraint.");
  }
  return assertObservedSchema(
    normalizedCatalog,
    {
      tables: observed.tables.map(normalize),
      objects: observed.objects.map((object) => ({
        ...object,
        sql: object.type === "table" && !exactTableSql(object.name) ? null : sql(object.sql),
      })),
    },
    profile,
    history,
  );
}
export function assertEmptyRecoveryTarget(
  catalog: TrustedCatalog,
  input: {
    serviceMode: string | undefined;
    profile: StorageProfile;
    schema: ObservedSchema;
    history?: MigrationHistoryEvidence;
    tableCounts: Record<string, number>;
    objectCount: number;
  },
) {
  if (input.serviceMode !== "recovery")
    fail("Restore requires recovery mode before any target write.");
  const classification = assertObservedSchema(catalog, input.schema, input.profile, input.history);
  for (const table of input.schema.tables) {
    const kind = classifyObservedTable(table.name);
    if (kind === "engine" || kind === "migration-history" || kind === "derived-index") continue;
    if (input.tableCounts[table.name] !== 0) fail(`Restore target is not empty: ${table.name}.`);
  }
  if (input.objectCount !== 0) fail("Restore target bucket is not empty.");
  return classification;
}
