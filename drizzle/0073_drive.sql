CREATE TABLE `drive_item` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`owner_user_id` text,
	`parent_id` text,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`type` text DEFAULT '' NOT NULL,
	`state` text NOT NULL,
	`current_version_id` text,
	`request_id` text NOT NULL,
	`created_by` text,
	`trashed_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`owner_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `drive_item_request` ON `drive_item` (`organization_id`,`request_id`);--> statement-breakpoint
CREATE INDEX `drive_item_folder` ON `drive_item` (`organization_id`,`parent_id`,`name`);--> statement-breakpoint
CREATE INDEX `drive_item_trash` ON `drive_item` (`organization_id`,`trashed_at`);--> statement-breakpoint
CREATE TABLE `drive_version` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`item_id` text NOT NULL,
	`object_key` text NOT NULL,
	`size` integer NOT NULL,
	`sha256` text NOT NULL,
	`state` text NOT NULL,
	`created_by` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`item_id`) REFERENCES `drive_item`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `drive_version_object_key_unique` ON `drive_version` (`object_key`);--> statement-breakpoint
CREATE INDEX `drive_version_item` ON `drive_version` (`organization_id`,`item_id`,`created_at`);