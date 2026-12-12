/** Reviewed derived mail search index (migration 0062). Drizzle cannot model FTS5
 * virtual tables; this exact DDL is the recovery catalog's review authority. */
const columns = [
  "subject",
  "body",
  "sender_name",
  "sender",
  "recipient",
  "cc",
  "bcc",
  "header_to",
] as const;
export const MAIL_SEARCH_TABLE = "mail_search";
/** External content without column sizes: FTS5 creates only these shadow tables. */
export const MAIL_SEARCH_TABLES = [
  MAIL_SEARCH_TABLE,
  "mail_search_config",
  "mail_search_data",
  "mail_search_idx",
] as const;

export const MAIL_SEARCH_TABLE_SQL = `CREATE VIRTUAL TABLE mail_search USING fts5(${columns.join(", ")}, content='mail', content_rowid='rowid', tokenize='trigram', columnsize=0)`;

const values = (row: "NEW" | "OLD") => columns.map((column) => `${row}.${column}`).join(", ");
const insert = `INSERT INTO mail_search(rowid, ${columns.join(", ")}) VALUES (NEW.rowid, ${values("NEW")});`;
const remove = `INSERT INTO mail_search(mail_search, rowid, ${columns.join(", ")}) VALUES ('delete', OLD.rowid, ${values("OLD")});`;
export const MAIL_SEARCH_TRIGGERS = [
  {
    name: "mail_search_insert",
    sql: `CREATE TRIGGER mail_search_insert AFTER INSERT ON mail
BEGIN
  ${insert}
END`,
  },
  {
    name: "mail_search_delete",
    sql: `CREATE TRIGGER mail_search_delete AFTER DELETE ON mail
BEGIN
  ${remove}
END`,
  },
  {
    name: "mail_search_update",
    sql: `CREATE TRIGGER mail_search_update AFTER UPDATE OF ${columns.join(", ")} ON mail
BEGIN
  ${remove}
  ${insert}
END`,
  },
] as const;
