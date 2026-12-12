CREATE TABLE `calendar_event_creation` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`event_id` text,
	`state` text NOT NULL,
	`input` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_creation_event` ON `calendar_event_creation` (`event_id`);--> statement-breakpoint
CREATE INDEX `calendar_creation_owner` ON `calendar_event_creation` (`organization_id`,`user_id`,`id`);