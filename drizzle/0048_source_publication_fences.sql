CREATE TABLE `source_mapping_publication_fence` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`source_journal_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`binding` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `source_mapping_fence_owner` ON `source_mapping_publication_fence` (`organization_id`,`id`);--> statement-breakpoint
CREATE INDEX `source_mapping_fence_source` ON `source_mapping_publication_fence` (`organization_id`,`source_journal_id`,`id`);
--> statement-breakpoint
CREATE TRIGGER source_mapping_fence_job_insert BEFORE INSERT ON mail_import_job
WHEN EXISTS (SELECT 1 FROM source_mapping_publication_fence WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'source_publication_identity_fenced');
END;
--> statement-breakpoint
CREATE TRIGGER source_mapping_fence_job_update BEFORE UPDATE OF id ON mail_import_job
WHEN EXISTS (SELECT 1 FROM source_mapping_publication_fence WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'source_publication_identity_fenced');
END;
--> statement-breakpoint
CREATE TRIGGER source_mapping_fence_insert BEFORE INSERT ON source_mapping_publication_fence
WHEN EXISTS (SELECT 1 FROM mail_import_job WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'source_publication_identity_admitted');
END;
--> statement-breakpoint
CREATE TRIGGER source_mapping_fence_update BEFORE UPDATE OF id ON source_mapping_publication_fence
WHEN EXISTS (SELECT 1 FROM mail_import_job WHERE id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'source_publication_identity_admitted');
END;
