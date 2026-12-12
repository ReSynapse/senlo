ALTER TABLE `mail` ADD `folder_changed_at` integer;--> statement-breakpoint
CREATE INDEX `mail_retention` ON `mail` (`folder_changed_at`) WHERE "mail"."folder" IN ('trash','spam');--> statement-breakpoint
CREATE TRIGGER mail_folder_changed AFTER UPDATE OF folder ON mail
WHEN NEW.folder IS NOT OLD.folder
BEGIN
  UPDATE mail SET folder_changed_at = CAST(unixepoch('subsecond') * 1000 AS INTEGER) WHERE rowid = NEW.rowid;
END;
--> statement-breakpoint
CREATE TRIGGER mail_folder_inserted AFTER INSERT ON mail
WHEN NEW.folder_changed_at IS NULL
BEGIN
  UPDATE mail SET folder_changed_at = CAST(unixepoch('subsecond') * 1000 AS INTEGER) WHERE rowid = NEW.rowid;
END;
--> statement-breakpoint
UPDATE mail SET folder_changed_at = CAST(unixepoch('subsecond') * 1000 AS INTEGER) WHERE folder_changed_at IS NULL;
