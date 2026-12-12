CREATE TABLE `mail_extraction` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`mail_id` text NOT NULL,
	`content_sha256` text NOT NULL,
	`source_sha256` text,
	`source_identity` text NOT NULL,
	`schema_revision` text NOT NULL,
	`adapter_revision` text NOT NULL,
	`model` text NOT NULL,
	`reference_date` text NOT NULL,
	`source_subject` text NOT NULL,
	`source_body` text NOT NULL,
	`source_received_at` text NOT NULL,
	`source_complete` integer DEFAULT true NOT NULL,
	`manual_requested_by` text,
	`manual_until` integer DEFAULT 0 NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer NOT NULL,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`attempt_token` text,
	`evidence` text,
	`reason` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`mail_id`) REFERENCES `mail`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`manual_requested_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mail_extraction_binding` ON `mail_extraction` (`organization_id`,`mail_id`,`content_sha256`,`source_identity`,`schema_revision`,`adapter_revision`,`model`,`reference_date`);--> statement-breakpoint
CREATE INDEX `mail_extraction_due` ON `mail_extraction` (`state`,`next_attempt_at`,`id`);--> statement-breakpoint
CREATE INDEX `mail_extraction_org_due` ON `mail_extraction` (`organization_id`,`state`,`next_attempt_at`,`id`);--> statement-breakpoint
CREATE INDEX `mail_extraction_org_created` ON `mail_extraction` (`organization_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `mail_extraction_budget` (
	`organization_id` text PRIMARY KEY NOT NULL,
	`tat` integer DEFAULT 0 NOT NULL,
	`claim_token` text,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `forward_delivery` ADD `classification_attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `forward_rule` ADD `invoice_condition` text;
--> statement-breakpoint
-- Only classifying rows have never attempted a provider send. Preserve their
-- classification debt while separating it from future transport attempts.
-- Malformed or already exhausted debt stays exhausted; all other states retain
-- their conservative historical transport-attempt count.
UPDATE `forward_delivery`
SET `classification_attempts` = CASE
  WHEN typeof(`attempts`) = 'integer' AND `attempts` BETWEEN 0 AND 3 THEN `attempts`
  ELSE 3
END,
`attempts` = 0
WHERE `state` = 'classifying';
