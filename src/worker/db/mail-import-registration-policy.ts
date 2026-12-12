/** Ordered string equality, retaining existing raw JSON when only spelling differs.
 * JSON1 decoded values are compared as BLOBs so embedded NUL and surrogate escape
 * distinctions survive. Ordinal keys preserve order/repeats while EXCEPT avoids
 * the quadratic virtual-table join. Equal array lengths make one-sided difference
 * sufficient. Nested CASE keeps malformed historical JSON out of JSON1. */
export const REGISTRATION_LABELS_SQL = `CASE WHEN json_valid(mail_import_entry.labels) THEN
  CASE WHEN json_type(mail_import_entry.labels)='array' THEN
    CASE WHEN json_array_length(mail_import_entry.labels)=json_array_length(excluded.labels)
      AND NOT EXISTS (
        SELECT 1 FROM json_each(mail_import_entry.labels) WHERE type<>'text'
        UNION ALL SELECT 1 FROM json_each(excluded.labels) WHERE type<>'text'
        UNION ALL SELECT 1 FROM (
          SELECT key,CAST(value AS BLOB) AS value FROM json_each(mail_import_entry.labels)
          EXCEPT SELECT key,CAST(value AS BLOB) AS value FROM json_each(excluded.labels)
        )
      ) THEN mail_import_entry.labels ELSE excluded.labels END
  ELSE excluded.labels END
ELSE excluded.labels END`;
