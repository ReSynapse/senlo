CREATE TABLE `mail_auto_reply` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mailbox_id` text NOT NULL,
	`sender_key` text NOT NULL,
	`mail_id` text,
	`reply_mail_id` text,
	`setting_revision` integer NOT NULL,
	`state` text NOT NULL,
	`reason` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mailbox_id`) REFERENCES `mailbox`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`reply_mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_auto_reply_sender` ON `mail_auto_reply` (`mailbox_id`,`sender_key`);--> statement-breakpoint
CREATE INDEX `mail_auto_reply_mail` ON `mail_auto_reply` (`mail_id`);--> statement-breakpoint
CREATE INDEX `mail_auto_reply_reply` ON `mail_auto_reply` (`reply_mail_id`);--> statement-breakpoint
CREATE INDEX `mail_auto_reply_org_created` ON `mail_auto_reply` (`organization_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `mailbox` ADD `signature` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `mailbox` ADD `auto_reply_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mailbox` ADD `auto_reply_subject` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `mailbox` ADD `auto_reply_body` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `mailbox` ADD `auto_reply_starts_at` integer;--> statement-breakpoint
ALTER TABLE `mailbox` ADD `auto_reply_ends_at` integer;--> statement-breakpoint
ALTER TABLE `mailbox` ADD `auto_reply_timezone` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `mailbox` ADD `auto_reply_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mailbox` ADD `auto_reply_by` text;