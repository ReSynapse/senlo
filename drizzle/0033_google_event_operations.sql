CREATE TABLE `google_event_operation` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`publication_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`event_id` text,
	`source_event_id` text NOT NULL,
	`initiated_by` text,
	`session_id` text NOT NULL,
	`kind` text NOT NULL,
	`state` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`input_hash` text NOT NULL,
	`payload` text NOT NULL,
	`remote` text,
	`claim_token` text,
	`reason` text,
	`lease_until` integer DEFAULT 0 NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `calendar_event`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`initiated_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `google_event_source_sequence` ON `google_event_operation` (`organization_id`,`source_event_id`,`sequence`);--> statement-breakpoint
CREATE UNIQUE INDEX `google_event_publication_sequence` ON `google_event_operation` (`publication_id`,`sequence`);--> statement-breakpoint
CREATE INDEX `google_event_owned_id` ON `google_event_operation` (`organization_id`,`id`);