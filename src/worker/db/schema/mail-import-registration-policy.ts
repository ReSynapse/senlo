/** Reviewed denial-only input guard. INSERT remains inert for raw history restore. */
const textColumns = [
  "id",
  "organization_id",
  "job_id",
  "source_key",
  "filename",
  "sha256",
  "metadata",
  "folder",
  "origin_folder",
  "received_at",
  "labels",
  "source_record_id",
  "source_fingerprint",
] as const;
const numberColumns = ["size", "unread", "starred", "protocol_version", "source_ordinal"] as const;
export const REGISTRATION_IMMUTABLE_TRIGGER_SQL = `CREATE TRIGGER mail_import_entry_immutable_input BEFORE UPDATE ON mail_import_entry
WHEN (OLD.protocol_version IN (0,2) OR NEW.protocol_version IN (0,2)) AND (
  ${[
    ...textColumns.map(
      (column) =>
        `(CAST(OLD.${column} AS BLOB) IS NOT CAST(NEW.${column} AS BLOB) OR typeof(OLD.${column}) IS NOT typeof(NEW.${column}))`,
    ),
    ...numberColumns.map(
      (column) =>
        `(OLD.${column} IS NOT NEW.${column} OR typeof(OLD.${column}) IS NOT typeof(NEW.${column}))`,
    ),
  ].join(" OR\n  ")}
)
BEGIN
  SELECT RAISE(ABORT, 'mail_import_entry_immutable');
END`;
