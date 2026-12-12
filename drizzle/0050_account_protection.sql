CREATE TABLE `account_action_proof` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`user_id` text NOT NULL,
	`security_generation` text NOT NULL,
	`epoch` integer NOT NULL,
	`factor_generation` integer NOT NULL,
	`method` text NOT NULL,
	`path` text NOT NULL,
	`body_sha256` text NOT NULL,
	`expires_at` integer NOT NULL,
	`consumed_by` text,
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_action_proof_session_idx` ON `account_action_proof` (`session_id`);--> statement-breakpoint
CREATE TABLE `account_factor` (
	`user_id` text PRIMARY KEY NOT NULL,
	`security_generation` text DEFAULT '' NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL,
	`secret` text,
	`recovery_codes` text,
	`last_step` integer DEFAULT -1 NOT NULL,
	`pending_id` text,
	`pending_session_id` text,
	`pending_secret` text,
	`pending_recovery_codes` text,
	`pending_expires_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `account_security` (
	`user_id` text PRIMARY KEY NOT NULL,
	`epoch` integer DEFAULT 0 NOT NULL,
	`changed_at` integer DEFAULT 0 NOT NULL,
	`required` integer DEFAULT false NOT NULL,
	`operator_blocked` integer DEFAULT false NOT NULL,
	`credential_pending` text,
	`attempts_at` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `account_security_environment` (
	`id` text PRIMARY KEY NOT NULL,
	`generation` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `account_security_guard` (
	`id` text PRIMARY KEY NOT NULL,
	`verdict` integer NOT NULL,
	CONSTRAINT "account_security_admitted" CHECK("account_security_guard"."verdict"=1)
);
--> statement-breakpoint
CREATE TABLE `account_session_protection` (
	`session_id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`security_generation` text NOT NULL,
	`epoch` integer NOT NULL,
	`primary_at` integer,
	`primary_kind` text,
	`factor_at` integer,
	`factor_generation` integer,
	`recovery_until` integer,
	`attempts_at` integer DEFAULT 0 NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_session_protection_user_idx` ON `account_session_protection` (`user_id`);
--> statement-breakpoint
CREATE TRIGGER account_security_credential_epoch AFTER UPDATE OF password ON account
WHEN OLD.password IS NOT NEW.password AND (OLD.provider_id='credential' OR NEW.provider_id='credential')
BEGIN
  INSERT INTO account_security(user_id,epoch,changed_at,required,attempts_at,attempts)
  VALUES(NEW.user_id,1,CAST(unixepoch('subsecond')*1000 AS INTEGER),0,0,0)
  ON CONFLICT(user_id) DO UPDATE SET epoch=account_security.epoch+1,changed_at=excluded.changed_at;
END;
