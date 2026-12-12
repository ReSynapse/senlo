import { sqliteTable, text, integer, uniqueIndex } from "drizzle-orm/sqlite-core";
import { organization } from "./auth.ts";
import { mailAttachment } from "./mail.ts";
import { mailImportEntry } from "./mail-transfer.ts";

/** Portable restore assets remain private reservations until the message commits. */
export const mailImportFile = sqliteTable(
  "mail_import_file",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    entryId: text("entry_id")
      .notNull()
      .references(() => mailImportEntry.id, { onDelete: "cascade" }),
    sourceFileId: text("source_file_id").notNull(),
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => mailAttachment.id, { onDelete: "cascade" }),
    sha256: text("sha256").notNull(),
    size: integer("size").notNull(),
  },
  (table) => [uniqueIndex("import_file_source").on(table.entryId, table.sourceFileId)],
);
