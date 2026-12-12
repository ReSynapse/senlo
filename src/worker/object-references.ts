/** Every column that stores a `MAIL_FILES` key, each in a table with
 * `organization_id`. Runtime-free: restore replay imports it. */
export const KEY_COLUMNS = [
  ["mail_import_object_attempt", "object_key"],
  ["mail_attachment", "object_key"],
  ["mail_original", "object_key"],
  ["mail_original", "evidence_object_key"],
  ["mail_original", "source_metadata_object_key"],
  ["mail_original", "snapshot_object_key"],
  ["drive_version", "object_key"],
] as const;
