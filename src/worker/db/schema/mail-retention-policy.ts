/** Reviewed folder-age triggers (migration 0064, ADR 0142). Every path that
 * inserts mail or changes its folder records when it entered that folder, which
 * Trash/Spam retention reads. Raw restoration inserts the archived value, so the
 * insert trigger is inert for restored rows. This exact DDL is the recovery
 * catalog's review authority. */
const now = "CAST(unixepoch('subsecond') * 1000 AS INTEGER)";
export const MAIL_RETENTION_TRIGGERS = [
  {
    name: "mail_folder_changed",
    sql: `CREATE TRIGGER mail_folder_changed AFTER UPDATE OF folder ON mail
WHEN NEW.folder IS NOT OLD.folder
BEGIN
  UPDATE mail SET folder_changed_at = ${now} WHERE rowid = NEW.rowid;
END`,
  },
  {
    name: "mail_folder_inserted",
    sql: `CREATE TRIGGER mail_folder_inserted AFTER INSERT ON mail
WHEN NEW.folder_changed_at IS NULL
BEGIN
  UPDATE mail SET folder_changed_at = ${now} WHERE rowid = NEW.rowid;
END`,
  },
] as const;
