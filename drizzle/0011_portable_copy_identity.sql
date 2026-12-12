DROP INDEX `original_content`;--> statement-breakpoint
ALTER TABLE `mail_original` ADD `copy_key` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `original_content` ON `mail_original` (`mailbox_id`,`sha256`,`copy_key`);