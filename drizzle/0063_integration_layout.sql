CREATE TABLE `integration_layout` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`user_id` text NOT NULL,
	`revision` integer NOT NULL,
	`preferences` text NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "integration_layout_revision" CHECK("integration_layout"."revision" BETWEEN 1 AND 2147483647),
	CONSTRAINT "integration_layout_json" CHECK(json_valid("integration_layout"."preferences"))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `integration_layout_scope` ON `integration_layout` (`organization_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `integration_layout_user` ON `integration_layout` (`user_id`);