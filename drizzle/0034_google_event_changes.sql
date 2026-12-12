CREATE TABLE `google_event_change` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`publication_operation_id` text NOT NULL,
	`publication_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`initiated_by` text,
	`session_id` text,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`input_hash` text NOT NULL,
	`payload` text NOT NULL,
	`remote` text,
	`cancellation` text,
	`claim_token` text,
	`reason` text,
	`lease_until` integer,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`publication_operation_id`) REFERENCES `google_event_operation`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`initiated_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `google_event_change_sequence` ON `google_event_change` (`publication_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `google_event_change_owned_id` ON `google_event_change` (`organization_id`,`id`);--> statement-breakpoint
CREATE INDEX `google_event_change_publication` ON `google_event_change` (`organization_id`,`publication_operation_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `google_event_owned_created` ON `google_event_operation` (`organization_id`,`created_at`,`id`);