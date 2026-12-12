CREATE TABLE `automation_call` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`filter_id` text NOT NULL,
	`mail_id` text NOT NULL,
	`endpoint_digest` text NOT NULL,
	`state` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`response_status` integer,
	`error` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`filter_id`) REFERENCES `mail_filter`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `automation_call_once` ON `automation_call` (`filter_id`,`mail_id`);--> statement-breakpoint
CREATE INDEX `automation_call_due` ON `automation_call` (`state`,`next_attempt_at`);--> statement-breakpoint
CREATE INDEX `automation_call_recent` ON `automation_call` (`filter_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `automation_call_mail` ON `automation_call` (`mail_id`);--> statement-breakpoint
CREATE INDEX `automation_call_org` ON `automation_call` (`organization_id`);--> statement-breakpoint
ALTER TABLE `mail_filter` ADD `endpoint_url` text;--> statement-breakpoint
ALTER TABLE `mail_filter` ADD `endpoint_secret` text;--> statement-breakpoint
ALTER TABLE `mail_filter` ADD `endpoint_secret_generation` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Archive is no longer a filter action (ADR 0251). A filter whose only action
-- was Archive is switched off, not removed, so its owner can give it another.
UPDATE `mail_filter` SET `enabled` = 0 WHERE `archive` = 1 AND `category_id` IS NULL AND `star` = 0 AND `mark_read` = 0 AND `trash` = 0;--> statement-breakpoint
UPDATE `mail_filter` SET `archive` = 0, `revision` = `revision` + 1 WHERE `archive` = 1;
