import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization } from "./auth.ts";
import { mailImportEntry } from "./mail-transfer.ts";
/** Immutable declarations, private chunks and a current seal claim. Object keys
 * and upload IDs are server generated; none are client authority. */
export const mailImportObject = sqliteTable(
  "mail_import_object",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    entryId: text("entry_id")
      .notNull()
      .references(() => mailImportEntry.id, { onDelete: "cascade" }),
    role: text("role", {
      enum: [
        "descriptor",
        "source-normalized",
        "attachment-index",
        "evidence",
        "source-metadata",
        "mime",
        "attachment-metadata",
        "attachment",
      ],
    }).notNull(),
    sourceId: text("source_id").notNull().default(""),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    chunks: text("chunks").notNull(),
    receivedMask: integer("received_mask").notNull().default(0),
    state: text("state", { enum: ["uploading", "sealing", "ready", "failed"] })
      .notNull()
      .default("uploading"),
    currentAttemptId: text("current_attempt_id"),
    leaseUntil: integer("lease_until").notNull().default(0),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("import_object_source").on(t.entryId, t.role, t.sourceId),
    index("import_object_org_entry").on(t.organizationId, t.entryId, t.id),
  ],
);
/** Every nonce has its own key. Late completions cannot overwrite another seal
 * or an already published blob; unknown upload IDs remain inspectable history. */
export const mailImportObjectAttempt = sqliteTable(
  "mail_import_object_attempt",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    objectId: text("object_id")
      .notNull()
      .references(() => mailImportObject.id, { onDelete: "cascade" }),
    objectKey: text("object_key").notNull().unique(),
    uploadId: text("upload_id"),
    state: text("state", { enum: ["sealing", "ready", "failed", "unknown"] })
      .notNull()
      .default("sealing"),
    etag: text("etag"),
    version: text("version"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("import_object_attempt_owner").on(t.organizationId, t.objectId, t.id)],
);
