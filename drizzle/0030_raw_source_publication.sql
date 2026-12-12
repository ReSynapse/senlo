ALTER TABLE `mail_import_entry` ADD `source_item_id` text REFERENCES mail_source_item(id);--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `source_snapshot_verified` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `source_metadata_verified` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `source_spam_verdict` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `import_entry_source_item` ON `mail_import_entry` (`job_id`,`source_item_id`) WHERE "mail_import_entry"."protocol_version"=3;--> statement-breakpoint
CREATE UNIQUE INDEX `import_entry_source_ordinal` ON `mail_import_entry` (`job_id`,`source_ordinal`) WHERE "mail_import_entry"."protocol_version"=3;--> statement-breakpoint
ALTER TABLE `mail_import_job` ADD `source_journal_id` text REFERENCES mail_source_job(id);--> statement-breakpoint
CREATE UNIQUE INDEX `import_job_source_journal` ON `mail_import_job` (`source_journal_id`);--> statement-breakpoint
CREATE INDEX `mail_rfc_parent` ON `mail` (`organization_id`,`mailbox_id`,`rfc_message_id`);