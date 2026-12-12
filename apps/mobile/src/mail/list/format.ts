import { CalendarClock, FileText, Inbox, Send, ShieldAlert, Trash2 } from "lucide-react-native";
import type { Mail } from "../../../../../src/core/contracts/mail.ts";
import { SERVICE_POLICY } from "../../../../../src/core/contracts/service-policy.ts";
import { splitQuotedReply } from "../../../../../src/core/mail-quote.ts";
import { plainTextOf } from "../../../../../src/core/mail-text.ts";
import type { MailModel } from "../../../../../src/core/models/mail.ts";
import type { IconType } from "../../calm";

/** The web rail's folders and views (ADR 0218), in its order. */
export const FOLDERS = ["inbox", "sent", "scheduled", "drafts", "spam", "trash"] as const;
export const FOLDER_ICONS: Record<(typeof FOLDERS)[number], IconType> = {
  inbox: Inbox,
  sent: Send,
  scheduled: CalendarClock,
  drafts: FileText,
  spam: ShieldAlert,
  trash: Trash2,
};

export const titleCase = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);
export const dateLabel = (date: string) =>
  new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(date));

// Enough text for the widest row; longer bodies only cost layout.
const PREVIEW_CHARS = 240;
const PREVIEW_SOURCE_CHARS = 4000;
/** The reply part of the body on one line, as the web row shows it. */
export function rowPreview(message: Mail) {
  return plainTextOf(splitQuotedReply(message.text.slice(0, PREVIEW_SOURCE_CHARS)).reply)
    .replace(/\s+/g, " ")
    .slice(0, PREVIEW_CHARS);
}

/** Plain confirmations fade on their own; warnings stay until dismissed (web MailNotices). */
export const CONFIRMATION =
  /^(Draft saved|Category updated|Message captured|Message accepted|Message restored|Message marked)/;

/** The list heading: a category's name, or the folder. */
export function listTitle(mail: MailModel) {
  const id = mail.categoryId.value;
  return id
    ? mail.categories.value.find((c) => c.id === id)?.name || "Inbox"
    : titleCase(mail.folder.value);
}

export function searchScope(mail: MailModel) {
  const title = listTitle(mail);
  return (
    (mail.categoryId.value ? `${titleCase(mail.folder.value)} · ${title}` : title) +
    (mail.starredOnly.value ? " · Starred" : "")
  );
}

const EMPTY: Record<string, [string, string]> = {
  inbox: ["Your inbox is empty", "New mail will appear here. You can also write a message."],
  sent: ["No sent messages", "Messages you send appear here."],
  scheduled: [
    "Nothing scheduled",
    "Pick a time next to Send and the message waits here until then.",
  ],
  drafts: ["No drafts", "Start a message and save a draft to pick it up later."],
  spam: [
    "No spam",
    `Messages marked as spam wait here for ${SERVICE_POLICY.spamRetentionDays} days before they’re deleted.`,
  ],
  trash: ["Your trash is empty", "Messages you move to trash appear here."],
};

/** The empty state's title and next step, following folder, category and query. */
export function emptyCopy(mail: MailModel): [string, string] {
  const title = listTitle(mail);
  if (mail.query.value.trim())
    return [
      "No matching conversations",
      "Try a different name, address or phrase, or clear your search.",
    ];
  if (mail.categoryId.value)
    return [
      `No conversations in ${title}`,
      "Assign this category to a conversation to find it here.",
    ];
  if (mail.starredOnly.value)
    return [
      `No starred messages in ${title}`,
      "Star a message in the reader to find it here later.",
    ];
  return EMPTY[mail.folder.value] ?? ["Nothing here", ""];
}
