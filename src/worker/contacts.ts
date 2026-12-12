import { and, desc, eq, inArray, or, sql, type AnyColumn } from "drizzle-orm";
import { rankContacts, type CorrespondenceRow } from "../core/contacts.ts";
import { createDb } from "./db/client.ts";
import { mail, mailbox } from "./db/schema/index.ts";
import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";

/** Recent messages whose people can match; enough for ranking without reading a whole mailbox. */
const SCANNED_MESSAGES = 400;

/**
 * People this workspace has corresponded with: senders of received mail and
 * recipients of sent mail, never sample mail, spam, trash or drafts.
 */
export async function workspaceContacts(env: AppBindings, orgId: string, query: string) {
  assertLiveService(env);
  const db = createDb(env.DB),
    needle = query.trim().toLowerCase();
  const matches = (field: AnyColumn) => sql`instr(lower(${field}), ${needle}) > 0`;
  const [rows, boxes] = await Promise.all([
    db
      .select({
        folder: mail.folder,
        originFolder: mail.originFolder,
        from: mail.from,
        senderName: mail.senderName,
        to: mail.to,
        cc: mail.cc,
        headerTo: mail.headerTo,
        receivedAt: mail.receivedAt,
      })
      .from(mail)
      .where(
        and(
          eq(mail.organizationId, orgId),
          inArray(mail.folder, ["inbox", "sent", "archive"]),
          eq(mail.isDemo, false),
          or(
            matches(mail.from),
            matches(mail.senderName),
            matches(mail.to),
            matches(mail.cc),
            matches(mail.headerTo),
          ),
        ),
      )
      .orderBy(desc(mail.receivedAt))
      .limit(SCANNED_MESSAGES),
    db.select({ address: mailbox.address }).from(mailbox).where(eq(mailbox.organizationId, orgId)),
  ]);
  const correspondence: CorrespondenceRow[] = rows.map((row) => ({
    direction: row.folder === "sent" || row.originFolder === "sent" ? "sent" : "received",
    from: row.from,
    senderName: row.senderName,
    to: row.to,
    cc: row.cc,
    headerTo: row.headerTo,
    receivedAt: row.receivedAt,
  }));
  return rankContacts(
    correspondence,
    needle,
    boxes.map((box) => box.address),
  );
}
