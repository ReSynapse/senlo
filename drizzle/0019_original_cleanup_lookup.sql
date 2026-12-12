DROP INDEX `original_lifecycle`;--> statement-breakpoint
CREATE INDEX `original_lifecycle` ON `mail_original` (`ingestion`,`mail_id`,`created_at`);