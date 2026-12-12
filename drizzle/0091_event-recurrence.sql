ALTER TABLE `calendar_event` ADD `recurrence_rule` text;--> statement-breakpoint
ALTER TABLE `calendar_event` ADD `recurrence_exdates` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `calendar_event` ADD `series_until` text;--> statement-breakpoint
ALTER TABLE `calendar_event` ADD `series_id` text;--> statement-breakpoint
ALTER TABLE `calendar_event` ADD `recurrence_id` text;--> statement-breakpoint
CREATE INDEX `event_org_series` ON `calendar_event` (`organization_id`) WHERE "calendar_event"."recurrence_rule" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `event_series` ON `calendar_event` (`series_id`) WHERE "calendar_event"."series_id" IS NOT NULL;