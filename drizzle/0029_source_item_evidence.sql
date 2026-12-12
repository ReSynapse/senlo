CREATE TABLE `mail_source_item` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`job_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`source_key` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`chunks` text NOT NULL,
	`received_mask` integer DEFAULT 0 NOT NULL,
	`state` text DEFAULT 'staging' NOT NULL,
	`preview` text,
	`source_file_id` text,
	`metadata_file_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`job_id`) REFERENCES `mail_source_job`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_file_id`) REFERENCES `mail_source_file`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`metadata_file_id`) REFERENCES `mail_source_file`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `source_item_ordinal` ON `mail_source_item` (`job_id`,`ordinal`);--> statement-breakpoint
CREATE UNIQUE INDEX `source_item_key` ON `mail_source_item` (`job_id`,`source_key`);--> statement-breakpoint
CREATE INDEX `source_item_owner` ON `mail_source_item` (`organization_id`,`job_id`,`ordinal`);--> statement-breakpoint
ALTER TABLE `mail_source_job` ADD `items_state` text DEFAULT 'staging' NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_source_job` ADD `verified_items` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_source_job` ADD `ready_items` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_source_job` ADD `rejected_items` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mail_source_job` ADD `items_hash` text;