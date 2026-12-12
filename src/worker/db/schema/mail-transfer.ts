import { sql } from "drizzle-orm";
import { blob, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization } from "./auth.ts";
import { mail, mailbox } from "./mail.ts";
import { mailSourceJob, mailSourceItem } from "./mail-source-import.ts";
import { importMappingReview } from "./import-mapping.ts";

const org = () =>
  text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
export const mailImportJob = sqliteTable(
  "mail_import_job",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    sourceJournalId: text("source_journal_id").references(() => mailSourceJob.id),
    mappingReviewId: text("mapping_review_id").references(() => importMappingReview.id),
    mappingRootSha256: text("mapping_root_sha256"),
    mappingIndexRevision: integer("mapping_index_revision"),
    predecessorPublicationId: text("predecessor_publication_id"),
    name: text("name").notNull(),
    source: text("source", { enum: ["proton", "eml", "mbox", "portable"] }).notNull(),
    expectedCount: integer("expected_count").notNull(),
    metadata: text("metadata").notNull(),
    state: text("state", { enum: ["active", "finishing", "complete"] })
      .notNull()
      .default("active"),
    finishOrdinal: integer("finish_ordinal").notNull().default(0),
    finishHash: text("finish_hash"),
    finishBytes: integer("finish_bytes").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("import_job_org").on(t.organizationId, t.id),
    index("import_job_source_history").on(t.organizationId, t.sourceJournalId, t.id),
    index("import_job_mapping_review").on(t.organizationId, t.mappingReviewId),
    uniqueIndex("import_job_source_predecessor")
      .on(t.sourceJournalId, t.predecessorPublicationId)
      .where(sql`${t.mappingReviewId} IS NOT NULL AND ${t.predecessorPublicationId} IS NOT NULL`),
  ],
);

/** Denial-only identity history survives source/mailbox deletion. Only deleting
 * its owning organization cascades this permanent admission fence. */
export const sourceMappingPublicationFence = sqliteTable(
  "source_mapping_publication_fence",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    sourceJournalId: text("source_journal_id").notNull(),
    mailboxId: text("mailbox_id").notNull(),
    binding: text("binding").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    index("source_mapping_fence_owner").on(t.organizationId, t.id),
    index("source_mapping_fence_source").on(t.organizationId, t.sourceJournalId, t.id),
  ],
);

/** Private bounded progress, independent of immutable mapping-review verification. */
export const sourceMappingExecution = sqliteTable(
  "source_mapping_execution",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    publicationId: text("publication_id")
      .notNull()
      .references(() => mailImportJob.id, { onDelete: "cascade" }),
    sourceItemId: text("source_item_id")
      .notNull()
      .references(() => mailSourceItem.id),
    sourceItemSha256: text("source_item_sha256").notNull(),
    revision: integer("revision").notNull().default(0),
    state: text("state", { enum: ["preparing", "prepared"] })
      .notNull()
      .default("preparing"),
    cursor: blob("cursor", { mode: "buffer" }).notNull(),
    projection: blob("projection", { mode: "buffer" }),
    projectionSha256: text("projection_sha256"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("source_mapping_execution_item").on(t.publicationId, t.sourceItemId),
    index("source_mapping_execution_owner").on(t.organizationId, t.publicationId, t.sourceItemId),
  ],
);

export const mailImportEntry = sqliteTable(
  "mail_import_entry",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    jobId: text("job_id")
      .notNull()
      .references(() => mailImportJob.id, { onDelete: "cascade" }),
    sourceMappingExecutionId: text("source_mapping_execution_id").references(
      () => sourceMappingExecution.id,
    ),
    sourceKey: text("source_key").notNull(),
    protocolVersion: integer("protocol_version").notNull().default(0),
    sourceRecordId: text("source_record_id"),
    sourceItemId: text("source_item_id").references(() => mailSourceItem.id),
    sourceSnapshotVerified: integer("source_snapshot_verified", { mode: "boolean" })
      .notNull()
      .default(false),
    sourceMetadataVerified: integer("source_metadata_verified", { mode: "boolean" })
      .notNull()
      .default(false),
    sourceSpamVerdict: text("source_spam_verdict", { enum: ["unknown", "spam"] })
      .notNull()
      .default("unknown"),
    sourceFingerprint: text("source_fingerprint"),
    sourceOrdinal: integer("source_ordinal"),
    replySourceId: text("reply_source_id"),
    publicationOriginalId: text("publication_original_id"),
    publicationAttempt: text("publication_attempt"),
    publicationCursor: integer("publication_cursor").notNull().default(0),
    publicationBytes: integer("publication_bytes").notNull().default(0),
    filename: text("filename").notNull(),
    sha256: text("sha256").notNull(),
    size: integer("size").notNull(),
    metadata: text("metadata").notNull(),
    folder: text("folder", {
      enum: ["inbox", "sent", "drafts", "archive", "trash", "spam"],
    }).notNull(),
    originFolder: text("origin_folder", { enum: ["inbox", "sent", "drafts"] }).notNull(),
    receivedAt: text("received_at").notNull(),
    unread: integer("unread", { mode: "boolean" }).notNull(),
    starred: integer("starred", { mode: "boolean" }).notNull(),
    labels: text("labels", { mode: "json" }).$type<string[]>().notNull(),
    state: text("state", {
      enum: ["pending", "importing", "imported", "duplicate", "rejected", "failed"],
    })
      .notNull()
      .default("pending"),
    reason: text("reason"),
    mailId: text("mail_id").references(() => mail.id, { onDelete: "set null" }),
  },
  (t) => [
    uniqueIndex("import_entry_source").on(t.jobId, t.sourceKey),
    index("import_entry_org_job").on(t.organizationId, t.jobId, t.id),
    index("import_entry_reply_source").on(t.jobId, t.organizationId, t.sourceRecordId),
    uniqueIndex("import_entry_v2_ordinal")
      .on(t.jobId, t.sourceOrdinal)
      .where(sql`${t.protocolVersion}=2`),
    uniqueIndex("import_entry_source_item")
      .on(t.jobId, t.sourceItemId)
      .where(sql`${t.protocolVersion}=3`),
    uniqueIndex("import_entry_source_ordinal")
      .on(t.jobId, t.sourceOrdinal)
      .where(sql`${t.protocolVersion}=3`),
    uniqueIndex("import_entry_v2_source")
      .on(t.jobId, t.sourceRecordId)
      .where(sql`${t.protocolVersion}=2`),
  ],
);

/** Original MIME and opaque provider metadata survive normalized inbox views. */
export const mailOriginal = sqliteTable(
  "mail_original",
  {
    id: text("id").primaryKey(),
    organizationId: org(),
    mailboxId: text("mailbox_id")
      .notNull()
      .references(() => mailbox.id, { onDelete: "cascade" }),
    mailId: text("mail_id").references(() => mail.id, { onDelete: "set null" }),
    candidateMailId: text("candidate_mail_id").notNull(),
    source: text("source").notNull(),
    // Lifecycle authority is independent of arbitrary provider/source provenance.
    ingestion: text("ingestion", { enum: ["import", "inbound"] })
      .notNull()
      .default("import"),
    mimeKind: text("mime_kind", { enum: ["original", "reconstructed"] })
      .notNull()
      .default("original"),
    sourceKey: text("source_key").notNull(),
    copyKey: text("copy_key").notNull().default(""),
    sha256: text("sha256").notNull(),
    size: integer("size").notNull(),
    objectKey: text("object_key").notNull().unique(),
    metadata: text("metadata").notNull(),
    evidenceObjectKey: text("evidence_object_key"),
    evidenceSha256: text("evidence_sha256"),
    evidenceSize: integer("evidence_size"),
    evidenceEncoding: text("evidence_encoding", { enum: ["typed-tree-v1"] }),
    sourceMetadataObjectKey: text("source_metadata_object_key"),
    sourceMetadataSha256: text("source_metadata_sha256"),
    sourceMetadataSize: integer("source_metadata_size"),
    snapshotObjectKey: text("snapshot_object_key"),
    snapshotSha256: text("snapshot_sha256"),
    snapshotSize: integer("snapshot_size"),
    labels: text("labels", { mode: "json" }).$type<string[]>().notNull(),
    state: text("state", { enum: ["pending", "ready"] })
      .notNull()
      .default("pending"),
    leaseUntil: integer("lease_until").notNull().default(0),
    attempt: text("attempt"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("original_content").on(t.mailboxId, t.sha256, t.copyKey),
    uniqueIndex("original_copy_identity")
      .on(t.mailboxId, t.copyKey)
      .where(sql`${t.copyKey} != ''`),
    uniqueIndex("original_mail").on(t.mailId),
    index("original_org").on(t.organizationId, t.mailboxId),
    // Covers the storage-usage sum.
    index("original_org_size").on(t.organizationId, t.size),
    index("original_lifecycle").on(t.ingestion, t.mailId, t.createdAt),
  ],
);
