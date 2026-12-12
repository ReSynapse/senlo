CREATE TABLE `attachment_sweep` (
	`id` text PRIMARY KEY NOT NULL,
	`cursor` text
);
--> statement-breakpoint
CREATE TABLE `mail_attachment` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mail_id` text,
	`object_key` text NOT NULL,
	`filename` text NOT NULL,
	`content_type` text NOT NULL,
	`disposition` text NOT NULL,
	`content_id` text,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`state` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_attachment_object_key_unique` ON `mail_attachment` (`object_key`);--> statement-breakpoint
CREATE INDEX `attachment_mail_state` ON `mail_attachment` (`mail_id`,`state`);--> statement-breakpoint
CREATE INDEX `attachment_cleanup` ON `mail_attachment` (`state`,`created_at`);--> statement-breakpoint
ALTER TABLE `mail` ADD `attachment_revision` integer DEFAULT 0 NOT NULL;