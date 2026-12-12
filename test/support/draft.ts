import type { DraftSnapshot } from "../../src/core/contracts/mail.ts";

/** Existing journeys explicitly observe the draft content before a human edit. */
export async function draftExpected(t: { env: { DB: D1Database } }, id: string) {
  const row = await t.env.DB.prepare(
    "SELECT mailbox_id AS mailboxId, recipient AS [to], cc, bcc, subject, body AS text, reply_to_id AS replyToId FROM mail WHERE id = ?",
  )
    .bind(id)
    .first<DraftSnapshot>();
  if (!row) throw new Error("Fixture draft is missing.");
  return row;
}
