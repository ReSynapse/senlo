ALTER TABLE `mail` ADD `cc` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `mail` ADD `bcc` text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE `mail` ADD `header_to` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `mail` ADD `reply_to` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `mail` ADD `rfc_message_id` text;--> statement-breakpoint
ALTER TABLE `mail` ADD `in_reply_to` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `mail` ADD `references` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `mail` ADD `provider_message_id` text;--> statement-breakpoint
ALTER TABLE `mail` ADD `headers_known` integer DEFAULT false NOT NULL;