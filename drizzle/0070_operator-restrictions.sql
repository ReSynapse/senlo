CREATE TABLE `operator_restriction` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`subject_id` text NOT NULL,
	`reason` text NOT NULL,
	`started_at` integer NOT NULL,
	`lifted_at` integer,
	`lift_reason` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `operator_restriction_active` ON `operator_restriction` (`kind`,`subject_id`) WHERE "operator_restriction"."lifted_at" IS NULL;--> statement-breakpoint
CREATE INDEX `operator_restriction_subject` ON `operator_restriction` (`subject_id`,`started_at`);