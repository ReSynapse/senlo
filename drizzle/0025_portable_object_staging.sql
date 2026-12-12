CREATE TABLE `mail_import_object` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`entry_id` text NOT NULL,
	`role` text NOT NULL,
	`source_id` text DEFAULT '' NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`chunks` text NOT NULL,
	`received_mask` integer DEFAULT 0 NOT NULL,
	`state` text DEFAULT 'uploading' NOT NULL,
	`current_attempt_id` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`entry_id`) REFERENCES `mail_import_entry`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `import_object_source` ON `mail_import_object` (`entry_id`,`role`,`source_id`);--> statement-breakpoint
CREATE INDEX `import_object_org_entry` ON `mail_import_object` (`organization_id`,`entry_id`,`id`);--> statement-breakpoint
CREATE TABLE `mail_import_object_attempt` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`object_id` text NOT NULL,
	`object_key` text NOT NULL,
	`upload_id` text,
	`state` text DEFAULT 'sealing' NOT NULL,
	`etag` text,
	`version` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`object_id`) REFERENCES `mail_import_object`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_import_object_attempt_object_key_unique` ON `mail_import_object_attempt` (`object_key`);--> statement-breakpoint
CREATE INDEX `import_object_attempt_owner` ON `mail_import_object_attempt` (`organization_id`,`object_id`,`id`);--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `protocol_version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `source_record_id` text;--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `source_fingerprint` text;--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `source_ordinal` integer;--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `reply_source_id` text;--> statement-breakpoint
CREATE INDEX `import_entry_reply_source` ON `mail_import_entry` (`job_id`,`organization_id`,`source_record_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `import_entry_v2_ordinal` ON `mail_import_entry` (`job_id`,`source_ordinal`) WHERE "mail_import_entry"."protocol_version"=2;--> statement-breakpoint
CREATE UNIQUE INDEX `import_entry_v2_source` ON `mail_import_entry` (`job_id`,`source_record_id`) WHERE "mail_import_entry"."protocol_version"=2;--> statement-breakpoint
ALTER TABLE `mail_import_job` ADD `finish_ordinal` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_import_job` ADD `finish_hash` text;--> statement-breakpoint
ALTER TABLE `mail_import_job` ADD `finish_bytes` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `evidence_object_key` text;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `evidence_sha256` text;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `evidence_size` integer;