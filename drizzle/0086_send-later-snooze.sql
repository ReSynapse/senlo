ALTER TABLE `mail` ADD `snoozed_until` integer;--> statement-breakpoint
ALTER TABLE `mail` ADD `listed_at` text;--> statement-breakpoint
ALTER TABLE `mail` ADD `scheduled_send_at` integer;--> statement-breakpoint
ALTER TABLE `mail` ADD `scheduled_send_intent` text;--> statement-breakpoint
ALTER TABLE `mail` ADD `scheduled_by` text;--> statement-breakpoint
ALTER TABLE `mail` ADD `scheduled_send_error` text;--> statement-breakpoint
CREATE INDEX `mail_org_folder_listed` ON `mail` (`organization_id`,`folder`,coalesce("listed_at", "received_at"),`id`);--> statement-breakpoint
CREATE INDEX `mail_org_starred_listed` ON `mail` (`organization_id`,coalesce("listed_at", "received_at"),`id`) WHERE "mail"."starred" = 1;--> statement-breakpoint
CREATE INDEX `mail_org_unread_awake` ON `mail` (`organization_id`,`folder`,`snoozed_until`) WHERE "mail"."unread" = 1;--> statement-breakpoint
CREATE INDEX `mail_scheduled_send` ON `mail` (`scheduled_send_at`) WHERE "mail"."delivery_state" = 'scheduled';