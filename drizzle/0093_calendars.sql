CREATE TABLE `calendar` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`name` text NOT NULL,
	`color` text NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `calendar_org` ON `calendar` (`organization_id`,`position`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_org_default` ON `calendar` (`organization_id`) WHERE "calendar"."is_default" = 1;--> statement-breakpoint
CREATE TABLE `calendar_feed` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`calendar_key` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_feed_token` ON `calendar_feed` (`token_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_feed_owner` ON `calendar_feed` (`organization_id`,`user_id`,`calendar_key`);--> statement-breakpoint
CREATE INDEX `calendar_feed_user` ON `calendar_feed` (`user_id`);--> statement-breakpoint
CREATE TABLE `calendar_hidden` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`calendar_key` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_hidden_choice` ON `calendar_hidden` (`organization_id`,`user_id`,`calendar_key`);--> statement-breakpoint
CREATE INDEX `calendar_hidden_user` ON `calendar_hidden` (`user_id`);--> statement-breakpoint
ALTER TABLE `calendar_event` ADD `calendar_id` text;--> statement-breakpoint
ALTER TABLE `calendar_event` ADD `ical_uid` text;--> statement-breakpoint
CREATE INDEX `event_calendar` ON `calendar_event` (`calendar_id`) WHERE "calendar_event"."calendar_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `event_org_uid` ON `calendar_event` (`organization_id`,`ical_uid`) WHERE "calendar_event"."ical_uid" IS NOT NULL;