CREATE TABLE `mail_source_file` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`job_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`path` text NOT NULL,
	`path_key` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`last_modified` integer NOT NULL,
	`chunks` integer NOT NULL,
	`state` text DEFAULT 'uploading' NOT NULL,
	`verified_chunks` integer DEFAULT 0 NOT NULL,
	`hash_state` text,
	`reason` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`job_id`) REFERENCES `mail_source_job`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `source_file_ordinal` ON `mail_source_file` (`job_id`,`ordinal`);--> statement-breakpoint
CREATE UNIQUE INDEX `source_file_path` ON `mail_source_file` (`job_id`,`path_key`);--> statement-breakpoint
CREATE INDEX `source_file_owner` ON `mail_source_file` (`organization_id`,`job_id`,`ordinal`);--> statement-breakpoint
CREATE TABLE `mail_source_job` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`name` text NOT NULL,
	`root` text NOT NULL,
	`state` text DEFAULT 'staging' NOT NULL,
	`verified_files` integer DEFAULT 0 NOT NULL,
	`verified_bytes` integer DEFAULT 0 NOT NULL,
	`inventory_hash` text NOT NULL,
	`last_path_key` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailbox`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `source_job_owner` ON `mail_source_job` (`organization_id`,`id`);--> statement-breakpoint
CREATE TABLE `mail_source_part` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`file_id` text NOT NULL,
	`part_index` integer NOT NULL,
	`chunks` text NOT NULL,
	`received_mask` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`file_id`) REFERENCES `mail_source_file`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `source_part_position` ON `mail_source_part` (`file_id`,`part_index`);--> statement-breakpoint
CREATE INDEX `source_part_owner` ON `mail_source_part` (`organization_id`,`file_id`,`part_index`);