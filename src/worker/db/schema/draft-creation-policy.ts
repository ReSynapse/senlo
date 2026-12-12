/** Exact migration 0066 DDL. Raw INSERT restoration does not run this trigger. */
export const DRAFT_CREATION_ERASURE_TRIGGER_SQL = `CREATE TRIGGER mail_draft_creation_erased AFTER DELETE ON mail
BEGIN
  UPDATE mail_draft_creation SET input_hash = NULL
  WHERE mail_id = OLD.id AND organization_id = OLD.organization_id;
END`;
