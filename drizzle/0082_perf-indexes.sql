CREATE INDEX `event_org_instant` ON `calendar_event` (`organization_id`,julianday("starts_at"),`id`);--> statement-breakpoint
CREATE INDEX `mail_org_folder_date` ON `mail` (`organization_id`,`folder`,`received_at`,`id`);--> statement-breakpoint
CREATE INDEX `mail_org_unread` ON `mail` (`organization_id`,`folder`) WHERE "mail"."unread" = 1;--> statement-breakpoint
CREATE INDEX `mail_org_starred` ON `mail` (`organization_id`,`received_at`,`id`) WHERE "mail"."starred" = 1;--> statement-breakpoint
CREATE INDEX `mail_org_reply` ON `mail` (`organization_id`,`reply_to_id`) WHERE "mail"."reply_to_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `attachment_org_state_size` ON `mail_attachment` (`organization_id`,`state`,`size`);--> statement-breakpoint
CREATE INDEX `mailbox_org` ON `mailbox` (`organization_id`);--> statement-breakpoint
CREATE INDEX `forward_delivery_org_mail` ON `forward_delivery` (`organization_id`,`mail_id`);--> statement-breakpoint
CREATE INDEX `drive_item_trashed` ON `drive_item` (`trashed_at`) WHERE "drive_item"."trashed_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX `drive_item_pending` ON `drive_item` (`created_at`) WHERE "drive_item"."state" = 'pending';--> statement-breakpoint
CREATE INDEX `drive_version_pending` ON `drive_version` (`created_at`) WHERE "drive_version"."state" = 'pending';