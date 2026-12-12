CREATE TABLE `import_mapping_page` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`review_id` text NOT NULL,
	`stream` text NOT NULL,
	`page_index` integer NOT NULL,
	`bytes` blob NOT NULL,
	`sha256` text NOT NULL,
	`inserted_revision` integer NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`review_id`) REFERENCES `import_mapping_review`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mapping_page_position` ON `import_mapping_page` (`review_id`,`stream`,`page_index`);--> statement-breakpoint
CREATE INDEX `mapping_page_owner` ON `import_mapping_page` (`organization_id`,`review_id`,`stream`,`page_index`);--> statement-breakpoint
CREATE TABLE `import_mapping_review` (
	`id` text PRIMARY KEY NOT NULL,
	`organization_id` text NOT NULL,
	`source_journal_id` text NOT NULL,
	`root` blob NOT NULL,
	`root_sha256` text NOT NULL,
	`state` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`catalog_pages` integer DEFAULT 0 NOT NULL,
	`catalog_records` integer DEFAULT 0 NOT NULL,
	`catalog_bytes` integer DEFAULT 0 NOT NULL,
	`catalog_chain` text NOT NULL,
	`rules_pages` integer DEFAULT 0 NOT NULL,
	`rules_records` integer DEFAULT 0 NOT NULL,
	`rules_bytes` integer DEFAULT 0 NOT NULL,
	`rules_chain` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`organization_id`) REFERENCES `organization`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_journal_id`) REFERENCES `mail_source_job`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mapping_review_owner` ON `import_mapping_review` (`organization_id`,`source_journal_id`,`id`);