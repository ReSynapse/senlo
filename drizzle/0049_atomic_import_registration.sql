CREATE TABLE `mail_import_registration_guard` (
	`id` text PRIMARY KEY NOT NULL,
	`verdict` integer NOT NULL,
	CONSTRAINT "mail_import_registration_admitted" CHECK("mail_import_registration_guard"."verdict"=1)
);
--> statement-breakpoint
CREATE TRIGGER mail_import_entry_immutable_input BEFORE UPDATE ON mail_import_entry
WHEN (OLD.protocol_version IN (0,2) OR NEW.protocol_version IN (0,2)) AND (
  (CAST(OLD.id AS BLOB) IS NOT CAST(NEW.id AS BLOB) OR typeof(OLD.id) IS NOT typeof(NEW.id)) OR
  (CAST(OLD.organization_id AS BLOB) IS NOT CAST(NEW.organization_id AS BLOB) OR typeof(OLD.organization_id) IS NOT typeof(NEW.organization_id)) OR
  (CAST(OLD.job_id AS BLOB) IS NOT CAST(NEW.job_id AS BLOB) OR typeof(OLD.job_id) IS NOT typeof(NEW.job_id)) OR
  (CAST(OLD.source_key AS BLOB) IS NOT CAST(NEW.source_key AS BLOB) OR typeof(OLD.source_key) IS NOT typeof(NEW.source_key)) OR
  (CAST(OLD.filename AS BLOB) IS NOT CAST(NEW.filename AS BLOB) OR typeof(OLD.filename) IS NOT typeof(NEW.filename)) OR
  (CAST(OLD.sha256 AS BLOB) IS NOT CAST(NEW.sha256 AS BLOB) OR typeof(OLD.sha256) IS NOT typeof(NEW.sha256)) OR
  (CAST(OLD.metadata AS BLOB) IS NOT CAST(NEW.metadata AS BLOB) OR typeof(OLD.metadata) IS NOT typeof(NEW.metadata)) OR
  (CAST(OLD.folder AS BLOB) IS NOT CAST(NEW.folder AS BLOB) OR typeof(OLD.folder) IS NOT typeof(NEW.folder)) OR
  (CAST(OLD.origin_folder AS BLOB) IS NOT CAST(NEW.origin_folder AS BLOB) OR typeof(OLD.origin_folder) IS NOT typeof(NEW.origin_folder)) OR
  (CAST(OLD.received_at AS BLOB) IS NOT CAST(NEW.received_at AS BLOB) OR typeof(OLD.received_at) IS NOT typeof(NEW.received_at)) OR
  (CAST(OLD.labels AS BLOB) IS NOT CAST(NEW.labels AS BLOB) OR typeof(OLD.labels) IS NOT typeof(NEW.labels)) OR
  (CAST(OLD.source_record_id AS BLOB) IS NOT CAST(NEW.source_record_id AS BLOB) OR typeof(OLD.source_record_id) IS NOT typeof(NEW.source_record_id)) OR
  (CAST(OLD.source_fingerprint AS BLOB) IS NOT CAST(NEW.source_fingerprint AS BLOB) OR typeof(OLD.source_fingerprint) IS NOT typeof(NEW.source_fingerprint)) OR
  (OLD.size IS NOT NEW.size OR typeof(OLD.size) IS NOT typeof(NEW.size)) OR
  (OLD.unread IS NOT NEW.unread OR typeof(OLD.unread) IS NOT typeof(NEW.unread)) OR
  (OLD.starred IS NOT NEW.starred OR typeof(OLD.starred) IS NOT typeof(NEW.starred)) OR
  (OLD.protocol_version IS NOT NEW.protocol_version OR typeof(OLD.protocol_version) IS NOT typeof(NEW.protocol_version)) OR
  (OLD.source_ordinal IS NOT NEW.source_ordinal OR typeof(OLD.source_ordinal) IS NOT typeof(NEW.source_ordinal))
)
BEGIN
  SELECT RAISE(ABORT, 'mail_import_entry_immutable');
END;
