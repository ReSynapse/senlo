CREATE TRIGGER mail_draft_creation_erased AFTER DELETE ON mail
BEGIN
  UPDATE mail_draft_creation SET input_hash = NULL
  WHERE mail_id = OLD.id AND organization_id = OLD.organization_id;
END;
