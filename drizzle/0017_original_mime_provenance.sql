ALTER TABLE `mail_original` ADD `mime_kind` text DEFAULT 'original' NOT NULL;
--> statement-breakpoint
-- Only the old importer's own validated reconstruction wrapper proves that
-- retained bytes were reconstructed. Provider metadata remains opaque.
UPDATE `mail_original` SET `mime_kind` = 'reconstructed'
WHERE `source` = 'portable' AND CASE WHEN json_valid(`metadata`) THEN
  json_type(`metadata`) = 'object'
  AND json_extract(`metadata`, '$.format') = 'senlo-portable-message-v1'
  AND json_type(`metadata`, '$.descriptor') = 'object'
  AND json_extract(`metadata`, '$.descriptor.eml.kind') = 'reconstructed'
  AND json_type(`metadata`, '$.descriptor.preservedOriginal') = 'null'
  AND json_extract(`metadata`, '$.descriptor.eml.sha256') = `sha256`
  AND json_extract(`metadata`, '$.descriptor.eml.size') = `size`
  AND json_extract(`metadata`, '$.descriptor.message.id') = `copy_key`
ELSE 0 END
AND EXISTS (
  SELECT 1 FROM `mail_import_entry` e JOIN `mail_import_job` j ON j.id = e.job_id
  WHERE e.organization_id = mail_original.organization_id
    AND j.organization_id = mail_original.organization_id
    AND j.mailbox_id = mail_original.mailbox_id AND j.source = 'portable'
    AND e.state IN ('imported', 'duplicate') AND e.mail_id = mail_original.mail_id
    AND e.source_key = mail_original.source_key
    AND e.sha256 = mail_original.sha256 AND e.size = mail_original.size
    AND e.metadata = mail_original.metadata
);
