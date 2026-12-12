CREATE INDEX `mail_org_body_bytes` ON `mail` (`organization_id`,length(CAST("body" AS BLOB)));--> statement-breakpoint
CREATE INDEX `original_org_size` ON `mail_original` (`organization_id`,`size`);--> statement-breakpoint
CREATE INDEX `drive_version_org_size` ON `drive_version` (`organization_id`,`size`);