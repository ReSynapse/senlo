CREATE TABLE `source_mapping_execution` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`publication_id` text NOT NULL,
	`source_item_id` text NOT NULL,
	`source_item_sha256` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`state` text DEFAULT 'preparing' NOT NULL,
	`cursor` blob NOT NULL,
	`projection` blob,
	`projection_sha256` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`publication_id`) REFERENCES `mail_import_job`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_item_id`) REFERENCES `mail_source_item`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `source_mapping_execution_item` ON `source_mapping_execution` (`publication_id`,`source_item_id`);--> statement-breakpoint
CREATE INDEX `source_mapping_execution_owner` ON `source_mapping_execution` (`organization_id`,`publication_id`,`source_item_id`);--> statement-breakpoint
ALTER TABLE `mail_import_entry` ADD `source_mapping_execution_id` text REFERENCES source_mapping_execution(id);