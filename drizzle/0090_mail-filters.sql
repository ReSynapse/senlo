CREATE TABLE `mail_filter` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mailbox_id` text,
	`name` text NOT NULL,
	`enabled` integer NOT NULL,
	`position` integer NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`conditions` text NOT NULL,
	`category_id` text,
	`archive` integer DEFAULT false NOT NULL,
	`star` integer DEFAULT false NOT NULL,
	`mark_read` integer DEFAULT false NOT NULL,
	`trash` integer DEFAULT false NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailbox`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`category_id`) REFERENCES `mail_category`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `mail_filter_org` ON `mail_filter` (`organization_id`,`position`,`id`);--> statement-breakpoint
CREATE INDEX `mail_filter_category` ON `mail_filter` (`category_id`);--> statement-breakpoint
CREATE INDEX `mail_filter_mailbox` ON `mail_filter` (`mailbox_id`);--> statement-breakpoint
ALTER TABLE `mail` ADD `filter_id` text;