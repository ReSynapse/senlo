CREATE TABLE `batch_guard` (
	`id` text PRIMARY KEY NOT NULL,
	`verdict` integer NOT NULL,
	CONSTRAINT "batch_guard_admitted" CHECK("batch_guard"."verdict"=1)
);
