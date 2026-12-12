/**
 * Notion task attempts copy the task title, notes and due date from the mail
 * they were made from. Deleting that mail forever keeps the journal's IDs,
 * input hash, states and Notion page IDs, which receipts and reconciliation
 * need (reconciliation matches the source URL and reference, never the text),
 * and replaces the copied text. Delete forever and restore replay share this.
 * It loads no Worker runtime, so the operator restore script can import it.
 */
export const NOTION_ERASED_TITLE = "Task from a deleted message";

/** Binds title, organization, organization, mail ID. */
export const NOTION_TASK_ERASURE = `UPDATE notion_task_attempt
  SET payload=json_set(payload,'$.snapshot.title',?,'$.snapshot.notes','','$.snapshot.dueDate',NULL)
  WHERE organization_id=? AND task_id IN
    (SELECT id FROM notion_task WHERE organization_id=? AND source_mail_id=?)`;
