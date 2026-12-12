-- Derived trigram index over the searched mail fields (docs/database.md#mail-search-index).
-- External content: the index stores no text copy; mail rowids are its keys.
CREATE VIRTUAL TABLE mail_search USING fts5(subject, body, sender_name, sender, recipient, cc, bcc, header_to, content='mail', content_rowid='rowid', tokenize='trigram', columnsize=0);
--> statement-breakpoint
CREATE TRIGGER mail_search_insert AFTER INSERT ON mail
BEGIN
  INSERT INTO mail_search(rowid, subject, body, sender_name, sender, recipient, cc, bcc, header_to) VALUES (NEW.rowid, NEW.subject, NEW.body, NEW.sender_name, NEW.sender, NEW.recipient, NEW.cc, NEW.bcc, NEW.header_to);
END;
--> statement-breakpoint
CREATE TRIGGER mail_search_delete AFTER DELETE ON mail
BEGIN
  INSERT INTO mail_search(mail_search, rowid, subject, body, sender_name, sender, recipient, cc, bcc, header_to) VALUES ('delete', OLD.rowid, OLD.subject, OLD.body, OLD.sender_name, OLD.sender, OLD.recipient, OLD.cc, OLD.bcc, OLD.header_to);
END;
--> statement-breakpoint
CREATE TRIGGER mail_search_update AFTER UPDATE OF subject, body, sender_name, sender, recipient, cc, bcc, header_to ON mail
BEGIN
  INSERT INTO mail_search(mail_search, rowid, subject, body, sender_name, sender, recipient, cc, bcc, header_to) VALUES ('delete', OLD.rowid, OLD.subject, OLD.body, OLD.sender_name, OLD.sender, OLD.recipient, OLD.cc, OLD.bcc, OLD.header_to);
  INSERT INTO mail_search(rowid, subject, body, sender_name, sender, recipient, cc, bcc, header_to) VALUES (NEW.rowid, NEW.subject, NEW.body, NEW.sender_name, NEW.sender, NEW.recipient, NEW.cc, NEW.bcc, NEW.header_to);
END;
--> statement-breakpoint
INSERT INTO mail_search(mail_search) VALUES ('rebuild');
