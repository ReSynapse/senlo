DROP INDEX `mail_inbound_id`;--> statement-breakpoint
ALTER TABLE `mail` ADD `envelope_from` text;--> statement-breakpoint
ALTER TABLE `mail` ADD `receipt_sha256` text;--> statement-breakpoint
CREATE INDEX `mail_inbound_message` ON `mail` (`mailbox_id`,`message_id`,`recipient`) WHERE "mail"."source" != 'import' AND "mail"."origin_folder" = 'inbox' AND "mail"."is_demo" = 0;--> statement-breakpoint
UPDATE `mail` SET `envelope_from` = (
  SELECT json_extract(o.`metadata`, '$.envelope.from') FROM `mail_original` o
  WHERE o.`mail_id` = `mail`.`id` AND o.`organization_id` = `mail`.`organization_id`
    AND o.`ingestion` = 'inbound' AND o.`state` = 'ready' AND json_valid(o.`metadata`)
    AND json_type(o.`metadata`, '$.envelope.from') = 'text'
  ORDER BY o.`created_at`, o.`id` LIMIT 1
)
WHERE `source` = 'inbound' AND `has_original` = 1 AND `envelope_to` IS NOT NULL;--> statement-breakpoint
UPDATE `mail` SET `receipt_sha256` = (
  SELECT o.`sha256` FROM `mail_original` o
  WHERE o.`mail_id` = `mail`.`id` AND o.`organization_id` = `mail`.`organization_id`
    AND o.`ingestion` = 'inbound' AND o.`state` = 'ready'
  ORDER BY o.`created_at`, o.`id` LIMIT 1
)
WHERE `source` = 'inbound' AND `envelope_from` IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM `mail` p JOIN `mail_original` po
      ON po.`mail_id` = p.`id` AND po.`organization_id` = p.`organization_id`
     AND po.`ingestion` = 'inbound' AND po.`state` = 'ready'
    WHERE p.`source` = 'inbound' AND p.`mailbox_id` = `mail`.`mailbox_id`
      AND p.`envelope_to` = `mail`.`envelope_to` AND p.`envelope_from` = `mail`.`envelope_from`
      AND po.`sha256` = (
        SELECT o.`sha256` FROM `mail_original` o
        WHERE o.`mail_id` = `mail`.`id` AND o.`organization_id` = `mail`.`organization_id`
          AND o.`ingestion` = 'inbound' AND o.`state` = 'ready'
        ORDER BY o.`created_at`, o.`id` LIMIT 1
      )
      AND (p.`received_at` < `mail`.`received_at` OR (p.`received_at` = `mail`.`received_at` AND p.`id` < `mail`.`id`))
  );--> statement-breakpoint
CREATE UNIQUE INDEX `mail_inbound_receipt` ON `mail` (`mailbox_id`,`envelope_to`,`envelope_from`,`receipt_sha256`) WHERE "mail"."receipt_sha256" IS NOT NULL;