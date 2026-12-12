CREATE TABLE `calendar_event_reminder` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`event_id` text NOT NULL,
	`offset_minutes` integer NOT NULL,
	`fire_at` text,
	`fired_start` text,
	`fired_at` integer,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`event_id`) REFERENCES `calendar_event`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_event_reminder_offset` ON `calendar_event_reminder` (`event_id`,`offset_minutes`);--> statement-breakpoint
CREATE INDEX `calendar_event_reminder_due` ON `calendar_event_reminder` (`fire_at`) WHERE "calendar_event_reminder"."fire_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `calendar_event_reminder_fired` ON `calendar_event_reminder` (`organization_id`,`fired_at`);--> statement-breakpoint
CREATE TABLE `calendar_reminder_setting` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`in_app` integer DEFAULT true NOT NULL,
	`by_mail` integer DEFAULT true NOT NULL,
	`default_offsets` text DEFAULT '[10]' NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_reminder_setting_scope` ON `calendar_reminder_setting` (`organization_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `calendar_reminder_setting_user` ON `calendar_reminder_setting` (`user_id`);