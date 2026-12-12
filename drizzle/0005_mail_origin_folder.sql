ALTER TABLE `mail` ADD `origin_folder` text DEFAULT 'inbox' NOT NULL;
--> statement-breakpoint
UPDATE `mail` SET `origin_folder` = CASE
  WHEN `folder` = 'sent' OR `delivery_state` = 'sent' THEN 'sent'
  WHEN `folder` = 'drafts' THEN 'drafts'
  ELSE 'inbox'
END;
