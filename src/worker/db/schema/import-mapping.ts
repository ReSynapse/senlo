import { blob, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization } from "./auth.ts";
import { mailSourceJob } from "./mail-source-import.ts";

/** Retained declarations only. No state in these tables authorizes publication. */
export const importMappingReview = sqliteTable(
  "import_mapping_review",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    sourceJournalId: text("source_journal_id")
      .notNull()
      .references(() => mailSourceJob.id, { onDelete: "cascade" }),
    root: blob("root", { mode: "buffer" }).notNull(),
    rootSha256: text("root_sha256").notNull(),
    state: text("state", { enum: ["uploading", "declared", "retired"] }).notNull(),
    revision: integer("revision").notNull().default(0),
    verificationState: text("verification_state", { enum: ["pending", "verifying", "verified"] })
      .notNull()
      .default("pending"),
    verificationRevision: integer("verification_revision").notNull().default(0),
    verificationCursor: blob("verification_cursor", { mode: "buffer" }),
    catalogPages: integer("catalog_pages").notNull().default(0),
    catalogRecords: integer("catalog_records").notNull().default(0),
    catalogBytes: integer("catalog_bytes").notNull().default(0),
    catalogChain: text("catalog_chain").notNull(),
    rulesPages: integer("rules_pages").notNull().default(0),
    rulesRecords: integer("rules_records").notNull().default(0),
    rulesBytes: integer("rules_bytes").notNull().default(0),
    rulesChain: text("rules_chain").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("mapping_review_owner").on(t.organizationId, t.sourceJournalId, t.id)],
);

/** Private immutable derived facts. A retained row alone grants no authority. */
export const importMappingIndex = sqliteTable(
  "import_mapping_index",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    reviewId: text("review_id")
      .notNull()
      .references(() => importMappingReview.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: [
        "group",
        "label-definition",
        "label-used",
        "metadata-id-page",
        "parser-spool",
        "catalog",
        "rule-field",
      ],
    }).notNull(),
    key: text("data_key").notNull(),
    ordinal: integer("ordinal").notNull(),
    selectorSha256: text("selector_sha256"),
    field: text("field"),
    whenOrigin: text("when_origin"),
    whenFolder: text("when_folder"),
    categoryId: text("category_id"),
    categoryName: text("category_name"),
    categoryDescription: text("category_description"),
    categoryColor: text("category_color"),
    bytes: blob("bytes", { mode: "buffer" }).notNull(),
    sha256: text("sha256").notNull(),
    insertedRevision: integer("inserted_revision").notNull(),
  },
  (t) => [
    uniqueIndex("mapping_index_key").on(t.reviewId, t.kind, t.key),
    index("mapping_index_owner").on(t.organizationId, t.reviewId, t.kind, t.key),
    index("mapping_index_earliest").on(
      t.organizationId,
      t.reviewId,
      t.kind,
      t.selectorSha256,
      t.field,
      t.whenOrigin,
      t.whenFolder,
      t.ordinal,
    ),
  ],
);

export const importMappingPage = sqliteTable(
  "import_mapping_page",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    reviewId: text("review_id")
      .notNull()
      .references(() => importMappingReview.id, { onDelete: "cascade" }),
    stream: text("stream", { enum: ["catalog", "rules"] }).notNull(),
    index: integer("page_index").notNull(),
    bytes: blob("bytes", { mode: "buffer" }).notNull(),
    sha256: text("sha256").notNull(),
    insertedRevision: integer("inserted_revision").notNull(),
  },
  (t) => [
    uniqueIndex("mapping_page_position").on(t.reviewId, t.stream, t.index),
    index("mapping_page_owner").on(t.organizationId, t.reviewId, t.stream, t.index),
  ],
);
