CREATE TABLE `mail_classification_budget` (
	`organization_id` text PRIMARY KEY NOT NULL,
	`day` text NOT NULL,
	`used` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `mail_sender_rule` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`sender` text NOT NULL,
	`verdict` text NOT NULL,
	`updated_by` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`updated_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_sender_rule_org_sender` ON `mail_sender_rule` (`organization_id`,`sender`);--> statement-breakpoint
ALTER TABLE `mail` ADD `sender_dmarc` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
CREATE INDEX `mail_org_sender_date` ON `mail` (`organization_id`,`sender`,`received_at`);