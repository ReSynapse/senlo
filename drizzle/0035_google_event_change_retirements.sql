CREATE TABLE `google_event_change_retirement` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`publication_operation_id` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`publication_operation_id`) REFERENCES `google_event_operation`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `google_event_change_retirement_parent` ON `google_event_change_retirement` (`organization_id`,`publication_operation_id`);