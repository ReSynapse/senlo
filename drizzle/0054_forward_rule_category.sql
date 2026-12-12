ALTER TABLE `forward_rule` ADD `category_id` text REFERENCES mail_category(id) ON DELETE cascade;--> statement-breakpoint
CREATE INDEX `forward_rule_category` ON `forward_rule` (`category_id`);