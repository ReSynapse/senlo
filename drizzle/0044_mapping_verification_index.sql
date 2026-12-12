CREATE TABLE `import_mapping_index` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`review_id` text NOT NULL,
	`kind` text NOT NULL,
	`data_key` text NOT NULL,
	`ordinal` integer NOT NULL,
	`selector_sha256` text,
	`field` text,
	`when_origin` text,
	`when_folder` text,
	`bytes` blob NOT NULL,
	`sha256` text NOT NULL,
	`inserted_revision` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`review_id`) REFERENCES `import_mapping_review`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mapping_index_key` ON `import_mapping_index` (`review_id`,`kind`,`data_key`);--> statement-breakpoint
CREATE INDEX `mapping_index_owner` ON `import_mapping_index` (`organization_id`,`review_id`,`kind`,`data_key`);--> statement-breakpoint
CREATE INDEX `mapping_index_earliest` ON `import_mapping_index` (`organization_id`,`review_id`,`kind`,`selector_sha256`,`field`,`when_origin`,`when_folder`,`ordinal`);--> statement-breakpoint
ALTER TABLE `import_mapping_review` ADD `verification_state` text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE `import_mapping_review` ADD `verification_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `import_mapping_review` ADD `verification_cursor` blob;