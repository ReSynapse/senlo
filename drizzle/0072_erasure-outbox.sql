CREATE TABLE `erasure_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`user_id` text,
	`organization_id` text,
	`subjects` text NOT NULL,
	`committed_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `erasure_outbox_committed` ON `erasure_outbox` (`committed_at`,`id`);