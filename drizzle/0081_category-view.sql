ALTER TABLE `mail_category` ADD `view` text DEFAULT 'chat' NOT NULL;--> statement-breakpoint
-- The untouched built-in Updates and Invoices categories open as pages, like new workspaces.
UPDATE `mail_category` SET `view` = 'page' WHERE (`name` = 'Updates' AND `description` = 'Newsletters, product updates and automated notifications') OR (`name` = 'Invoices' AND `description` = 'Invoices, bills and payment requests addressed to this business');
