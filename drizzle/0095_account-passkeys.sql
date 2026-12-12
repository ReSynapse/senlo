CREATE TABLE `account_passkey` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`credential_id` text NOT NULL,
	`public_key` text NOT NULL,
	`counter` integer DEFAULT 0 NOT NULL,
	`backup_eligible` integer DEFAULT false NOT NULL,
	`backed_up` integer DEFAULT false NOT NULL,
	`user_verifying` integer DEFAULT false NOT NULL,
	`transports` text DEFAULT '[]' NOT NULL,
	`name` text NOT NULL,
	`created_at` integer NOT NULL,
	`last_used_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `account_passkey_credential_idx` ON `account_passkey` (`credential_id`);--> statement-breakpoint
CREATE INDEX `account_passkey_user_idx` ON `account_passkey` (`user_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `account_factor` ADD `totp_unissued` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `account_security` ADD `passkey_reviewed_at` integer DEFAULT 0 NOT NULL;