ALTER TABLE `mail_attachment` ADD `archive_id` text;--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `publication_original_id` text;--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `publication_attempt` text;--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `publication_cursor` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `publication_bytes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `evidence_encoding` text;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `source_metadata_object_key` text;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `source_metadata_sha256` text;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `source_metadata_size` integer;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `snapshot_object_key` text;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `snapshot_sha256` text;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `snapshot_size` integer;