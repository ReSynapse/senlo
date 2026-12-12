ALTER TABLE `mail_original` ADD `ingestion` text DEFAULT 'import' NOT NULL;--> statement-breakpoint
CREATE INDEX `original_lifecycle` ON `mail_original` (`ingestion`,`created_at`);--> statement-breakpoint
-- Provider source names do not establish lifecycle authority. Only a ready,
-- owned live-mail receipt proves historical inbound ingestion. Unmatched
-- abandoned history stays import/retained rather than guessing its origin.
UPDATE `mail_original` SET `ingestion` = 'inbound'
WHERE `state` = 'ready' AND `source` = 'inbound'
  AND EXISTS (
    SELECT 1 FROM `mail` m
    WHERE m.id = mail_original.mail_id
      AND m.organization_id = mail_original.organization_id
      AND m.mailbox_id = mail_original.mailbox_id
      AND m.source = 'inbound' AND m.is_demo = 0 AND m.has_original = 1
  );
