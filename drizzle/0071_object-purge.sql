CREATE TABLE `object_purge` (
	`object_key` text PRIMARY KEY NOT NULL,
	`retired_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `object_purge_due` ON `object_purge` (`retired_at`,`object_key`);