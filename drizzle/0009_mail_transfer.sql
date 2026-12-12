CREATE TABLE `mail_import_entry` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`job_id` text NOT NULL,
	`source_key` text NOT NULL,
	`filename` text NOT NULL,
	`sha256` text NOT NULL,
	`size` integer NOT NULL,
	`metadata` text NOT NULL,
	`folder` text NOT NULL,
	`origin_folder` text NOT NULL,
	`received_at` text NOT NULL,
	`unread` integer NOT NULL,
	`starred` integer NOT NULL,
	`labels` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`reason` text,
	`mail_id` text,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`job_id`) REFERENCES `mail_import_job`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `import_entry_source` ON `mail_import_entry` (`job_id`,`source_key`);--> statement-breakpoint
CREATE INDEX `import_entry_org_job` ON `mail_import_entry` (`organization_id`,`job_id`,`id`);--> statement-breakpoint
CREATE TABLE `mail_import_job` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`name` text NOT NULL,
	`source` text NOT NULL,
	`expected_count` integer NOT NULL,
	`metadata` text NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailbox`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `import_job_org` ON `mail_import_job` (`organization_id`,`id`);--> statement-breakpoint
CREATE TABLE `mail_original` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`mail_id` text,
	`candidate_mail_id` text NOT NULL,
	`source` text NOT NULL,
	`source_key` text NOT NULL,
	`sha256` text NOT NULL,
	`size` integer NOT NULL,
	`object_key` text NOT NULL,
	`metadata` text NOT NULL,
	`labels` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`attempt` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailbox`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_original_object_key_unique` ON `mail_original` (`object_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `original_source` ON `mail_original` (`mailbox_id`,`source`,`source_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `original_mail` ON `mail_original` (`mail_id`);--> statement-breakpoint
CREATE INDEX `original_org` ON `mail_original` (`organization_id`,`mailbox_id`);--> statement-breakpoint
DROP INDEX `mail_inbound_id`;--> statement-breakpoint
ALTER TABLE `mail` ADD `source` text DEFAULT 'native' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `mail_inbound_id` ON `mail` (`mailbox_id`,`message_id`,`recipient`) WHERE "mail"."source" != 'import';