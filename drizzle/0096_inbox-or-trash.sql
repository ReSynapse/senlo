-- Inbox or Trash (ADR 0250): Archive and Snooze are retired. Data only; the
-- `archive` folder value, `auto_archive` and the snooze columns stay until a
-- later contract step. Every statement is idempotent, so rerunning it after a
-- restore of an older backup is safe.
-- Snoozed mail returns to the inbox now, at the top, as waking early did.
UPDATE mail SET listed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE snoozed_until > CAST(unixepoch('subsecond') * 1000 AS INTEGER);
--> statement-breakpoint
UPDATE mail SET snoozed_until = NULL WHERE snoozed_until IS NOT NULL;
--> statement-breakpoint
-- Archived mail goes back where Restore sent it (Inbox for received mail), read.
-- The mail_folder_changed trigger stamps folder_changed_at.
UPDATE mail SET
  folder = CASE WHEN origin_folder = 'inbox' AND spam_verdict = 'spam' THEN 'spam' ELSE origin_folder END,
  unread = 0,
  send_revision = send_revision + (origin_folder = 'drafts')
WHERE folder = 'archive';
--> statement-breakpoint
UPDATE mail_category SET auto_archive = 0 WHERE auto_archive = 1;
