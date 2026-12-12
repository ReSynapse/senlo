ALTER TABLE `mail` ADD `envelope_to` text;
--> statement-breakpoint
UPDATE `mail` SET `envelope_to` = `recipient`
WHERE `source` = 'inbound'
   OR (`source` = 'native' AND `origin_folder` = 'inbox' AND `is_demo` = 0);
