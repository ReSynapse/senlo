/**
 * Where imported mail lands (ADR 0250). senlo has no Archive: mail is in a
 * folder or in Trash. Import plans, saved mappings and portable archives may
 * still say `archive` as source evidence; such mail lands in its original
 * folder (Inbox for received mail), marked read.
 */
export function importLanding<F extends string>(
  folder: F,
  originFolder: "inbox" | "sent" | "drafts",
  unread: boolean,
): { folder: Exclude<F, "archive"> | "inbox" | "sent" | "drafts"; unread: boolean } {
  return folder === "archive"
    ? { folder: originFolder, unread: false }
    : { folder: folder as Exclude<F, "archive">, unread };
}
