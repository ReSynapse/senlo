import { INTEGRATION_LAYOUT_TABLE_SQL } from "../../src/worker/db/schema/integration-layout-policy.ts";
/** Exact reviewed schema policy. Credential epoch UPDATE is inert during raw
 * INSERT restoration; no schema object is accepted from archive authority. */
import { REGISTRATION_IMMUTABLE_TRIGGER_SQL } from "../../src/worker/db/schema/mail-import-registration-policy.ts";
import { BATCH_GUARD_TABLE_SQL } from "../../src/worker/db/schema/batch-guard-policy.ts";
import type { SchemaObject } from "./catalog-contract.ts";
import { ACCOUNT_CREDENTIAL_EPOCH_TRIGGER_SQL } from "../../src/worker/db/schema/account-security-policy.ts";
import { DERIVED_INDEX_TABLES, RECOVERY_GUARD_TABLES } from "./catalog-contract.ts";
import {
  MAIL_SEARCH_TABLE,
  MAIL_SEARCH_TABLE_SQL,
  MAIL_SEARCH_TABLES,
  MAIL_SEARCH_TRIGGERS,
} from "../../src/worker/db/schema/mail-search-policy.ts";
import { MAIL_RETENTION_TRIGGERS } from "../../src/worker/db/schema/mail-retention-policy.ts";
import { DRAFT_CREATION_ERASURE_TRIGGER_SQL } from "../../src/worker/db/schema/draft-creation-policy.ts";

const definitions = [
  [
    "source_mapping_fence_job_insert",
    "INSERT",
    "mail_import_job",
    "source_mapping_publication_fence",
    "fenced",
  ],
  [
    "source_mapping_fence_job_update",
    "UPDATE OF id",
    "mail_import_job",
    "source_mapping_publication_fence",
    "fenced",
  ],
  [
    "source_mapping_fence_insert",
    "INSERT",
    "source_mapping_publication_fence",
    "mail_import_job",
    "admitted",
  ],
  [
    "source_mapping_fence_update",
    "UPDATE OF id",
    "source_mapping_publication_fence",
    "mail_import_job",
    "admitted",
  ],
] as const;
const expected: SchemaObject[] = definitions.map(([name, event, table, opposite, outcome]) => ({
  type: "trigger" as const,
  name,
  table,
  sql: `CREATE TRIGGER ${name} BEFORE ${event} ON ${table}
WHEN EXISTS (SELECT 1 FROM ${opposite} WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'source_publication_identity_${outcome}');
END`,
}));
expected.push({
  type: "trigger",
  name: "mail_import_entry_immutable_input",
  table: "mail_import_entry",
  sql: REGISTRATION_IMMUTABLE_TRIGGER_SQL,
});

expected.push({
  type: "trigger",
  name: "account_security_credential_epoch",
  table: "account",
  sql: ACCOUNT_CREDENTIAL_EPOCH_TRIGGER_SQL,
});

if (DERIVED_INDEX_TABLES.join() !== MAIL_SEARCH_TABLES.join())
  throw new Error("unreviewed_recovery_schema_object");
for (const trigger of [...MAIL_SEARCH_TRIGGERS, ...MAIL_RETENTION_TRIGGERS])
  expected.push({ type: "trigger", name: trigger.name, table: "mail", sql: trigger.sql });
expected.push({
  type: "trigger",
  name: "mail_draft_creation_erased",
  table: "mail",
  sql: DRAFT_CREATION_ERASURE_TRIGGER_SQL,
});

/** Only exact reviewed identity/immutable-input, credential-epoch, search-index, folder-age and draft-erasure triggers are admitted. Missing, changed,
 * additional or relocated triggers and all views fail closed, including on excluded tables. */
export function assertRecoverySchemaObjects(objects: readonly SchemaObject[]) {
  const search = objects.filter(
    (object) => object.type === "table" && object.name.startsWith(MAIL_SEARCH_TABLE),
  );
  if (
    search
      .map((object) => object.name)
      .sort()
      .join() !== [...MAIL_SEARCH_TABLES].sort().join() ||
    search.find((object) => object.name === MAIL_SEARCH_TABLE)?.sql?.trim() !==
      MAIL_SEARCH_TABLE_SQL
  )
    throw new Error("unreviewed_recovery_schema_object");
  for (const name of RECOVERY_GUARD_TABLES) {
    const guards = objects.filter((object) => object.type === "table" && object.name === name);
    if (guards.length !== 1 || !reviewedRecoveryGuardTable(guards[0]!))
      throw new Error("unreviewed_recovery_schema_object");
  }
  const layouts = objects.filter(
    (object) => object.type === "table" && object.name === "integration_layout",
  );
  if (layouts.length !== 1 || !reviewedIntegrationLayoutTable(layouts[0]!))
    throw new Error("unreviewed_recovery_schema_object");
  const triggers = objects.filter((object) => object.type === "trigger");
  if (objects.some((object) => object.type === "view") || triggers.length !== expected.length)
    throw new Error("unreviewed_recovery_schema_object");
  for (const required of expected) {
    const actual = triggers.find((object) => object.name === required.name);
    if (
      !actual ||
      actual.table !== required.table ||
      actual.sql?.replace(/\r\n/g, "\n").trim() !== required.sql
    )
      throw new Error("unreviewed_recovery_schema_object");
  }
}

/** The reviewed required-empty table CHECKs; all other arbitrary D1 constraints stay refused. */
export function reviewedRecoveryGuardTable(object: SchemaObject) {
  return (
    object.type === "table" &&
    object.name === "batch_guard" &&
    object.table === "batch_guard" &&
    object.sql?.replace(/\r\n/g, "\n").trim() === BATCH_GUARD_TABLE_SQL
  );
}

/** Explicit exception for this one exact schema, never a general CHECK allowlist. */
export function reviewedIntegrationLayoutTable(object: SchemaObject) {
  return (
    object.type === "table" &&
    object.name === "integration_layout" &&
    object.table === "integration_layout" &&
    object.sql?.replace(/\r\n/g, "\n").trim() === INTEGRATION_LAYOUT_TABLE_SQL
  );
}
