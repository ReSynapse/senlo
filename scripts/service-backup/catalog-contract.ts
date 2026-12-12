/** Pure trusted catalog shapes and fixed table inventory; no compiler/storage initialization. */
export const TABLES = [
  "account",
  "account_action_proof",
  "account_factor",
  "account_passkey",
  "account_security",
  "account_security_environment",
  "account_session_protection",
  "address_grant",
  "agent_draft_operation",
  "attachment_sweep",
  "automation_call",
  "batch_guard",
  "billing_account",
  "calendar",
  "calendar_event",
  "calendar_event_attendee",
  "calendar_event_creation",
  "calendar_event_meeting",
  "calendar_event_reminder",
  "calendar_feed",
  "calendar_hidden",
  "calendar_reminder_setting",
  "chat_usage",
  "domain_claim",
  "domain_order",
  "domain_purchase_lock",
  "drive_item",
  "drive_version",
  "erasure_outbox",
  "forward_delivery",
  "forward_destination",
  "forward_rule",
  "import_mapping_index",
  "import_mapping_page",
  "import_mapping_review",
  "integration_layout",
  "invitation",
  "jwks",
  "mail",
  "mail_attachment",
  "mail_auto_reply",
  "mail_category",
  "mail_classification_budget",
  "mail_domain",
  "mail_domain_routing",
  "mail_draft_creation",
  "mail_extraction",
  "mail_extraction_budget",
  "mail_filter",
  "mail_import_entry",
  "mail_import_file",
  "mail_import_job",
  "mail_import_object",
  "mail_import_object_attempt",
  "mail_original",
  "mail_send_attempt",
  "mail_sender_rule",
  "mail_source_file",
  "mail_source_item",
  "mail_source_job",
  "mail_source_part",
  "mailbox",
  "member",
  "notion_connection",
  "notion_mapping",
  "notion_oauth_state",
  "notion_task",
  "notion_task_attempt",
  "oauth_access_token",
  "oauth_client",
  "oauth_client_assertion",
  "oauth_client_resource",
  "oauth_consent",
  "oauth_refresh_token",
  "oauth_resource",
  "object_purge",
  "operator_restriction",
  "organization",
  "public_address_reservation",
  "public_send_usage",
  "push_subscription",
  "session",
  "source_mapping_execution",
  "source_mapping_publication_fence",
  "sso_provider",
  "terms_acceptance",
  "user",
  "verification",
  "webhook_event",
  "workspace_ai_setting",
  "workspace_object_key",
] as const;
export type TableName = (typeof TABLES)[number];
/** Transaction-only guards must be empty in every capture/archive/restore. */
export const RECOVERY_GUARD_TABLES = ["batch_guard"] as const;
export const isRecoveryGuardTableName = (name: string) =>
  RECOVERY_GUARD_TABLES.some((table) => table === name);
export const TABLE_ORDER = [
  "account_security_environment",
  "batch_guard",
  "attachment_sweep",
  "jwks",
  "oauth_client_assertion",
  "oauth_resource",
  "object_purge",
  "erasure_outbox",
  "operator_restriction",
  "organization",
  "mail_extraction_budget",
  "mail_classification_budget",
  "user",
  "public_address_reservation",
  "public_send_usage",
  "terms_acceptance",
  "account_security",
  "account_factor",
  "account_passkey",
  "verification",
  "webhook_event",
  "account",
  "billing_account",
  "forward_destination",
  "integration_layout",
  "workspace_object_key",
  "invitation",
  "mail_category",
  "mail_domain",
  "mailbox",
  "member",
  "mail_sender_rule",
  "drive_item",
  "drive_version",
  "workspace_ai_setting",
  "chat_usage",
  "address_grant",
  "push_subscription",
  "oauth_client",
  "session",
  "account_session_protection",
  "account_action_proof",
  "agent_draft_operation",
  "sso_provider",
  "mail_draft_creation",
  "domain_claim",
  "domain_order",
  "forward_rule",
  "mail_filter",
  "mail",
  "mail_auto_reply",
  "automation_call",
  "mail_extraction",
  "mail_domain_routing",
  "mail_source_job",
  "source_mapping_publication_fence",
  "import_mapping_review",
  "import_mapping_index",
  "import_mapping_page",
  "mail_source_file",
  "mail_source_part",
  "mail_source_item",
  "mail_import_job",
  "source_mapping_execution",
  "oauth_client_resource",
  "oauth_consent",
  "oauth_refresh_token",
  "calendar_event",
  "calendar_event_creation",
  "calendar_event_attendee",
  "calendar_event_meeting",
  "calendar_event_reminder",
  "calendar_reminder_setting",
  "calendar",
  "calendar_hidden",
  "calendar_feed",
  "domain_purchase_lock",
  "forward_delivery",
  "mail_attachment",
  "mail_import_entry",
  "mail_original",
  "mail_send_attempt",
  "oauth_access_token",
  "mail_import_file",
  "notion_connection",
  "notion_mapping",
  "notion_oauth_state",
  "notion_task",
  "notion_task_attempt",
  "mail_import_object",
  "mail_import_object_attempt",
] as const satisfies readonly TableName[];

export interface BuildIdentity {
  gitCommit: string;
  gitTree: string;
  workerBundleSha256: string;
  lockfileSha256: string;
  schemaSnapshotSha256: string;
  sqliteSchemaSha256: string;
  migrationFilesSha256: string;
  nonsecretConfigSha256: string;
}
export interface TrustedColumn {
  name: string;
  type: string;
  notNull: boolean;
  primaryKey: number;
  defaultSql: string | null;
  hidden: number;
}
export interface TrustedForeignKey {
  table: string;
  columns: string[];
  referencedColumns: string[];
  onUpdate: string;
  onDelete: string;
  match: string;
}
export interface TrustedIndex {
  name: string;
  unique: boolean;
  origin: string;
  partial: boolean;
  sql: string | null;
  columns: {
    cid: number;
    name: string | null;
    descending: boolean;
    collation: string | null;
    key: boolean;
  }[];
}
export interface TrustedTable {
  name: TableName;
  primaryKey: string;
  /** Physical migrated order, not Drizzle/snapshot declaration order. */
  columns: string[];
  columnDefinitions: TrustedColumn[];
  foreignKeys: TrustedForeignKey[];
  indexes: TrustedIndex[];
  rowid: true;
  /** Trusted insertion skeleton only: explicit rowid then raw cells. The
   * adapter must generate trusted casts for validated cell tags where needed
   * (e.g. binary UTF-8 as TEXT and decimal int64 as INTEGER), never archive SQL.
   */
  insertTemplate: string;
}
export interface SchemaObject {
  type: "table" | "index" | "view" | "trigger";
  name: string;
  table: string;
  sql: string | null;
}
export interface ObservedTable extends Omit<
  TrustedTable,
  "name" | "primaryKey" | "insertTemplate" | "rowid"
> {
  name: string;
  rowid: boolean;
}
export interface ObservedSchema {
  tables: ObservedTable[];
  objects: SchemaObject[];
}
export interface TrustedCatalog {
  identity: BuildIdentity;
  tables: TrustedTable[];
  insertOrder: readonly TableName[];
  migrations: { relativeName: string; sha256: string }[];
  engineTables: readonly string[];
  engineJournalPolicy: "verify-if-present-never-restore";
  schemaObjects: SchemaObject[];
  /** Diagnostic only. D1 compatibility is not established by Node SQLite. */
  referenceSqliteVersion: string;
}

export type StorageProfile = "test-helper" | "cf-managed";
export const DEV_CAPTURE_TABLES = [
  "dev_mailbox",
  "dev_mailbox_files",
  "dev_mailbox_envelope",
] as const;
/** Exact exclusions only. Unknown sqlite_* / _cf_* names are NOT accepted. */
export const ENGINE_TABLES = [
  "sqlite_sequence",
  "sqlite_stat1",
  "sqlite_stat4",
  "_cf_KV",
  "_cf_METADATA",
] as const;
export const MIGRATION_TABLE = "d1_migrations";
/** The FTS5 mail search index and its shadow tables. Mail triggers rebuild it on
 * restore; its cells are never captured. The schema policy checks its exact DDL
 * and that these names equal src/worker/db/schema/mail-search-policy.ts. */
export const DERIVED_INDEX_TABLES = [
  "mail_search",
  "mail_search_config",
  "mail_search_data",
  "mail_search_idx",
] as const;
export type TableClassification =
  | "application"
  | "migration-history"
  | "development-capture"
  | "derived-index"
  | "engine";
