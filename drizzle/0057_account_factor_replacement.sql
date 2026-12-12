ALTER TABLE `account_security` ADD `factor_replacement_required` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `account_security` SET `factor_replacement_required` = 1
WHERE EXISTS (
  SELECT 1 FROM `account_session_protection` p
  JOIN `session` s ON s.`id` = p.`session_id` AND s.`user_id` = p.`user_id`
  WHERE p.`user_id` = `account_security`.`user_id` AND p.`recovery_until` IS NOT NULL
);
