ALTER TABLE `forward_destination` ADD `challenge_sends` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
UPDATE `forward_destination` SET `challenge_sends` = json_array(`sent_at`) WHERE `sent_at` > 0;
