DROP INDEX `original_source`;--> statement-breakpoint
CREATE UNIQUE INDEX `original_content` ON `mail_original` (`mailbox_id`,`sha256`);--> statement-breakpoint
ALTER TABLE `mail` ADD `has_original` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mail` ADD `content_truncated` integer DEFAULT false NOT NULL;