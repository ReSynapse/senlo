ALTER TABLE `mail_source_job` ADD `publication_head_id` text;--> statement-breakpoint
UPDATE `mail_source_job` SET `publication_head_id`=(SELECT j.id FROM `mail_import_job` j WHERE j.source_journal_id=mail_source_job.id AND j.organization_id=mail_source_job.organization_id AND j.mailbox_id=mail_source_job.mailbox_id) WHERE EXISTS(SELECT 1 FROM `mail_import_job` j WHERE j.source_journal_id=mail_source_job.id AND j.organization_id=mail_source_job.organization_id AND j.mailbox_id=mail_source_job.mailbox_id);--> statement-breakpoint
DROP INDEX `import_job_source_journal`;--> statement-breakpoint
ALTER TABLE `mail_import_job` ADD `mapping_review_id` text REFERENCES import_mapping_review(id);--> statement-breakpoint
ALTER TABLE `mail_import_job` ADD `mapping_root_sha256` text;--> statement-breakpoint
ALTER TABLE `mail_import_job` ADD `mapping_index_revision` integer;--> statement-breakpoint
ALTER TABLE `mail_import_job` ADD `predecessor_publication_id` text;--> statement-breakpoint
CREATE INDEX `import_job_source_history` ON `mail_import_job` (`organization_id`,`source_journal_id`,`id`);--> statement-breakpoint
CREATE INDEX `import_job_mapping_review` ON `mail_import_job` (`organization_id`,`mapping_review_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `import_job_source_predecessor` ON `mail_import_job` (`source_journal_id`,`predecessor_publication_id`) WHERE "mail_import_job"."mapping_review_id" IS NOT NULL AND "mail_import_job"."predecessor_publication_id" IS NOT NULL;--> statement-breakpoint
