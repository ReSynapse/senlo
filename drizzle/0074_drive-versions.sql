ALTER TABLE `drive_version` ADD `request_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `drive_version_request` ON `drive_version` (`organization_id`,`request_id`);