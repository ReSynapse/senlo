ALTER TABLE `mail` ADD `spam_verdict` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE `mail` ADD `spam_source` text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE `mail` ADD `spam_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `mail` ADD `spam_classified_at` text;