import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization } from "./auth.ts";
import { mailbox } from "./mail.ts";
export const mailSourceJob = sqliteTable(
  "mail_source_job",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    root: text("root").notNull(),
    folderMapping: text("folder_mapping"),
    // Logical pointer checked with the owned publication tuple in SQL/audit;
    // avoiding a reverse FK keeps organization deletion acyclic.
    publicationHeadId: text("publication_head_id"),
    state: text("state", { enum: ["staging", "source_verified"] })
      .notNull()
      .default("staging"),
    verifiedFiles: integer("verified_files").notNull().default(0),
    verifiedBytes: integer("verified_bytes").notNull().default(0),
    inventoryHash: text("inventory_hash").notNull(),
    lastPathKey: text("last_path_key"),
    itemsState: text("items_state", { enum: ["staging", "verifying", "verified"] })
      .notNull()
      .default("staging"),
    verifiedItems: integer("verified_items").notNull().default(0),
    readyItems: integer("ready_items").notNull().default(0),
    rejectedItems: integer("rejected_items").notNull().default(0),
    itemsHash: text("items_hash"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("source_job_owner").on(t.organizationId, t.id)],
);
export const mailSourceFile = sqliteTable(
  "mail_source_file",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    jobId: text("job_id")
      .notNull()
      .references(() => mailSourceJob.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    // JSON-quoted UTF-16 preserves lone surrogate code units through D1 TEXT.
    path: text("path").notNull(),
    pathKey: text("path_key").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    lastModified: integer("last_modified").notNull(),
    chunks: integer("chunks").notNull(),
    state: text("state", { enum: ["uploading", "verifying", "verified", "failed"] })
      .notNull()
      .default("uploading"),
    verifiedChunks: integer("verified_chunks").notNull().default(0),
    hashState: text("hash_state"),
    reason: text("reason", { enum: ["hash_mismatch"] }),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("source_file_ordinal").on(t.jobId, t.ordinal),
    uniqueIndex("source_file_path").on(t.jobId, t.pathKey),
    index("source_file_owner").on(t.organizationId, t.jobId, t.ordinal),
    index("source_file_owned_path").on(t.organizationId, t.jobId, t.state, t.path),
  ],
);
export const mailSourcePart = sqliteTable(
  "mail_source_part",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    fileId: text("file_id")
      .notNull()
      .references(() => mailSourceFile.id, { onDelete: "cascade" }),
    index: integer("part_index").notNull(),
    chunks: text("chunks").notNull(),
    receivedMask: integer("received_mask").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("source_part_position").on(t.fileId, t.index),
    index("source_part_owner").on(t.organizationId, t.fileId, t.index),
  ],
);

/** Typed source records remain independent of publishable mail/date constraints. */
export const mailSourceItem = sqliteTable(
  "mail_source_item",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    jobId: text("job_id")
      .notNull()
      .references(() => mailSourceJob.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    sourceKey: text("source_key").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    chunks: text("chunks").notNull(),
    receivedMask: integer("received_mask").notNull().default(0),
    state: text("state", { enum: ["staging", "verified"] })
      .notNull()
      .default("staging"),
    // This compact projection is JSON-quoted as a whole to preserve exact UTF-16.
    preview: text("preview"),
    sourceFileId: text("source_file_id").references(() => mailSourceFile.id),
    metadataFileId: text("metadata_file_id").references(() => mailSourceFile.id),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("source_item_ordinal").on(t.jobId, t.ordinal),
    uniqueIndex("source_item_key").on(t.jobId, t.sourceKey),
    index("source_item_owner").on(t.organizationId, t.jobId, t.ordinal),
  ],
);
