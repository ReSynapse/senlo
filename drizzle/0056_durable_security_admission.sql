ALTER TABLE `account_security` ADD `enrollment_start_tat` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `account_security` ADD `proof_mint_tat` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `account_session_protection` ADD `enrollment_start_tat` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `account_session_protection` ADD `proof_mint_tat` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `account_action_proof_expiry_idx` ON `account_action_proof` (`expires_at`,`id`);--> statement-breakpoint
CREATE INDEX `account_action_proof_user_expiry_idx` ON `account_action_proof` (`user_id`,`expires_at`,`id`);--> statement-breakpoint
CREATE INDEX `account_factor_pending_expiry_idx` ON `account_factor` (`pending_expires_at`,`user_id`);