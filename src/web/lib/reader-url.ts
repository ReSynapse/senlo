/**
 * The mailbox mirrors the open message into `/app?workspace=…&mail=…`, the link it
 * already resolves, and the open folder into `folder`/`category`/`starred`/`view`,
 * so a refresh reopens both. These keys only describe the reader:
 * changing them is not navigation and must not cancel in-flight requests.
 */
const READER_KEYS = ["workspace", "mail"] as const;
/** The mailbox view (folder, category, Starred filter, side view) rides along the same way. */
const MAILBOX_KEYS = ["folder", "category", "starred", "view"] as const;

const FOLDERS = new Set(["inbox", "sent", "scheduled", "drafts", "spam", "trash"]);
const VIEWS = new Set(["mail", "calendar", "agents", "categories", "domains"]);

export type MailboxView = {
  folder: string;
  category: string;
  starred: boolean;
  view: "mail" | "calendar" | "agents" | "categories" | "domains";
};

/** The address that identifies navigation, without the open-message and mailbox keys. */
export function navigationContext(href: string): string {
  const url = new URL(href);
  for (const key of [...READER_KEYS, ...MAILBOX_KEYS]) url.searchParams.delete(key);
  return url.href;
}

/** The mailbox view a reload should restore; unknown values fall back to the Inbox. */
export function mailboxFromSearch(search: string): MailboxView {
  const query = new URLSearchParams(search);
  const folder = query.get("folder") ?? "";
  const view = query.get("view") ?? "";
  return {
    folder: FOLDERS.has(folder) ? folder : "inbox",
    category: query.get("category")?.slice(0, 200) ?? "",
    starred: query.get("starred") === "1",
    view: VIEWS.has(view) ? (view as MailboxView["view"]) : "mail",
  };
}

/**
 * The address with the mailbox view, leaving defaults (Inbox, no category, all mail,
 * the mailbox itself) out so `/app` stays clean. Returns null when nothing changes.
 */
export function mailboxHref(href: string, mailbox: MailboxView): string | null {
  const url = new URL(href);
  const query = url.searchParams;
  const before = query.toString();
  const values: Record<(typeof MAILBOX_KEYS)[number], string> = {
    folder: mailbox.folder === "inbox" ? "" : mailbox.folder,
    category: mailbox.category,
    starred: mailbox.starred ? "1" : "",
    view: mailbox.view === "mail" ? "" : mailbox.view,
  };
  for (const key of MAILBOX_KEYS) {
    if (values[key]) query.set(key, values[key]);
    else query.delete(key);
  }
  if (query.toString() === before) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * The address with the open message, or without it when `mail` is null. Returns
 * null when nothing changes. An event link is dropped: one link opens one item.
 */
export function readerHref(href: string, mail: string | null, workspace: string | null) {
  const url = new URL(href);
  const current = url.searchParams;
  if (mail && workspace) {
    if (current.get("mail") === mail && current.get("workspace") === workspace) return null;
    current.delete("event");
    current.set("workspace", workspace);
    current.set("mail", mail);
  } else {
    if (!current.has("mail")) return null;
    for (const key of READER_KEYS) current.delete(key);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}
