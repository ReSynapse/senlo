ALTER TABLE `import_mapping_index` ADD `category_id` text;--> statement-breakpoint
ALTER TABLE `import_mapping_index` ADD `category_name` text;--> statement-breakpoint
ALTER TABLE `import_mapping_index` ADD `category_description` text;--> statement-breakpoint
ALTER TABLE `import_mapping_index` ADD `category_color` text;--> statement-breakpoint
CREATE INDEX `category_org_id` ON `mail_category` (`organization_id`,`id`);