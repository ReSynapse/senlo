import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization, user } from "./auth.ts";
import { mail } from "./mail.ts";
import type { NotionFieldMapping } from "../../../core/contracts/notion-types.ts";
import type { NotionStoredTaskPayload } from "../../notion-types.ts";

const org = () =>
  text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const actor = (name: string) => text(name).references(() => user.id, { onDelete: "set null" });

export const notionConnection = sqliteTable(
  "notion_connection",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    state: text("state", {
      enum: ["connecting", "active", "reconnect_required", "revoked"],
    }).notNull(),
    revision: integer("revision").notNull().default(0),
    workspaceId: text("workspace_id"),
    workspaceName: text("workspace_name"),
    botId: text("bot_id"),
    accessCiphertext: text("access_ciphertext"),
    refreshCiphertext: text("refresh_ciphertext"),
    tokenGeneration: integer("token_generation").notNull().default(0),
    refreshState: text("refresh_state", { enum: ["idle", "refreshing", "unknown"] })
      .notNull()
      .default("idle"),
    refreshAttemptToken: text("refresh_attempt_token"),
    refreshLeaseUntil: integer("refresh_lease_until").notNull().default(0),
    // Pointer deliberately has no FK: a new authorization reserves the connection
    // before its intent exists, and the two records must not form a restore cycle.
    activeConnectIntentId: text("active_connect_intent_id"),
    connectedBy: actor("connected_by"),
    connectedAt: integer("connected_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("notion_connection_org").on(t.organizationId),
    index("notion_connection_refresh").on(t.refreshState, t.refreshLeaseUntil),
  ],
);

export const notionOAuthState = sqliteTable(
  "notion_oauth_state",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Historical identity, not a cookie/token. A current session row is required
    // separately at every authority boundary; retain the ID after sign-out.
    sessionId: text("session_id"),
    channel: text("channel", { enum: ["web", "native"] })
      .notNull()
      .default("web"),
    connectionId: text("connection_id")
      .notNull()
      .references(() => notionConnection.id, { onDelete: "cascade" }),
    connectionRevision: integer("connection_revision").notNull(),
    stateHash: text("state_hash").notNull(),
    state: text("state", {
      enum: ["pending", "exchanging", "complete", "failed", "expired", "unknown"],
    }).notNull(),
    revision: integer("revision").notNull().default(0),
    claimToken: text("claim_token"),
    leaseUntil: integer("lease_until").notNull().default(0),
    expiresAt: integer("expires_at").notNull(),
    // Evidence of a DB publication, never an OAuth/access/refresh credential.
    grantHash: text("grant_hash"),
    reason: text("reason"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    completedAt: integer("completed_at"),
  },
  (t) => [
    uniqueIndex("notion_oauth_state_hash").on(t.stateHash),
    index("notion_oauth_owner").on(t.organizationId, t.userId, t.id),
    index("notion_oauth_expiry").on(t.state, t.expiresAt),
  ],
);

export const notionMapping = sqliteTable(
  "notion_mapping",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    connectionId: text("connection_id")
      .notNull()
      .references(() => notionConnection.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull(),
    dataSourceId: text("data_source_id").notNull(),
    dataSourceName: text("data_source_name").notNull(),
    projectDataSourceId: text("project_data_source_id"),
    fields: text("fields", { mode: "json" }).$type<NotionFieldMapping>().notNull(),
    schemaHash: text("schema_hash").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
    revision: integer("revision").notNull().default(0),
    createdBy: actor("created_by"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [uniqueIndex("notion_mapping_org").on(t.organizationId)],
);

/** Stable destination/source binding survives mapping edits and definitive
 * failed attempts. Only a fresh immutable attempt may retry a definite refusal. */
export const notionTask = sqliteTable(
  "notion_task",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    mailId: text("mail_id").references(() => mail.id, { onDelete: "set null" }),
    sourceMailId: text("source_mail_id").notNull(),
    sourceIdentity: text("source_identity").notNull(),
    workspaceId: text("workspace_id").notNull(),
    dataSourceId: text("data_source_id").notNull(),
    connectionId: text("connection_id").references(() => notionConnection.id, {
      onDelete: "set null",
    }),
    reference: text("reference").notNull(),
    state: text("state", { enum: ["open", "created", "conflict"] })
      .notNull()
      .default("open"),
    revision: integer("revision").notNull().default(0),
    // Same acyclic pointer pattern as mail.active_send_attempt_id. Final CAS and
    // journal predicates, not client input, establish the active attempt.
    activeAttemptId: text("active_attempt_id"),
    pageId: text("page_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("notion_task_source").on(t.organizationId, t.dataSourceId, t.sourceIdentity),
    uniqueIndex("notion_task_reference").on(t.reference),
    index("notion_task_mail").on(t.organizationId, t.mailId, t.dataSourceId),
  ],
);

export const notionTaskAttempt = sqliteTable(
  "notion_task_attempt",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    taskId: text("task_id")
      .notNull()
      .references(() => notionTask.id, { onDelete: "cascade" }),
    connectionId: text("connection_id").references(() => notionConnection.id, {
      onDelete: "set null",
    }),
    mappingId: text("mapping_id").references(() => notionMapping.id, { onDelete: "set null" }),
    mappingRevision: integer("mapping_revision").notNull(),
    tokenGeneration: integer("token_generation").notNull(),
    initiatedBy: actor("initiated_by"),
    state: text("state", {
      enum: ["preparing", "writing", "created", "not_created", "unknown", "conflict", "cancelled"],
    }).notNull(),
    revision: integer("revision").notNull().default(0),
    inputHash: text("input_hash").notNull(),
    payload: text("payload", { mode: "json" }).$type<NotionStoredTaskPayload>().notNull(),
    attemptToken: text("attempt_token"),
    leaseUntil: integer("lease_until").notNull().default(0),
    pageId: text("page_id"),
    evidencePageIds: text("evidence_page_ids", { mode: "json" }).$type<string[]>().notNull(),
    reason: text("reason"),
    createdAt: integer("created_at").notNull(),
    startedAt: integer("started_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("notion_attempt_task").on(t.organizationId, t.taskId, t.id),
    index("notion_attempt_due").on(t.state, t.leaseUntil),
  ],
);
