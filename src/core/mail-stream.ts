/*
 * Stream presentation rules shared by web and Expo: who wrote a message
 * (you, a draft awaiting you, or someone else) and which soft tint marks a
 * person. Authorship comes from the stored folder only; the UI never infers
 * that something was sent from a draft's state.
 */
type FolderedMail = {
  folder: string;
  originFolder: "inbox" | "sent" | "drafts";
};

export type StreamAuthor = "theirs" | "mine" | "draft";
export const PERSON_TONES = ["violet", "blue", "sage", "amber", "rose"] as const;
export type PersonTone = (typeof PERSON_TONES)[number];

export function streamAuthor(message: FolderedMail): StreamAuthor {
  const folder = message.folder === "trash" ? message.originFolder : message.folder;
  return folder === "drafts" ? "draft" : folder === "sent" ? "mine" : "theirs";
}

/** Recipient list entries, split on commas outside quotes and angle brackets. */
function recipientEntries(list: string): string[] {
  const items: string[] = [];
  let current = "",
    quoted = false,
    angled = false;
  for (const char of list) {
    if (char === '"') quoted = !quoted;
    else if (char === "<") angled = true;
    else if (char === ">") angled = false;
    if (char === "," && !quoted && !angled) {
      items.push(current);
      current = "";
    } else current += char;
  }
  items.push(current);
  return items.map((item) => item.trim()).filter(Boolean);
}

/**
 * Who a list row names: the sender for received mail, or the first recipient for
 * your sent mail and drafts (with "+N" for the rest), so Drafts and Sent don't
 * show your own name on every row.
 */
export function rowPerson(
  message: FolderedMail & { from: string; senderName: string; to: string; cc?: string },
): { name: string; label: string; address: string; recipient: boolean } {
  if (streamAuthor(message) === "theirs") {
    const name = message.senderName || message.from;
    return { name, label: name, address: message.from, recipient: false };
  }
  const entries = recipientEntries([message.to, message.cc ?? ""].join(","));
  const first = entries[0];
  if (!first) return { name: "", label: "No recipient yet", address: "", recipient: true };
  const match = /^(.*?)<([^>]*)>\s*$/.exec(first);
  const address = (match ? match[2]! : first).trim();
  const name =
    (match ? match[1]! : "")
      .trim()
      .replace(/^"(.*)"$/, "$1")
      .trim() || address;
  const others = entries.length - 1;
  return { name, label: others ? `${name} +${others}` : name, address, recipient: true };
}

/** A sender reads as a person when they give a first and last name and their address starts
 * with that first name ("Nina Patel" <nina@…>); companies and services ("Harbor Accounting"
 * <billing@…>, "Linear") do not. */
export function looksLikePerson(name: string, address: string): boolean {
  const words = (name || "").trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return false;
  const first = words[0]!.toLowerCase().replace(/[^\p{L}]/gu, "");
  const bare = /<([^>]+)>/.exec(address)?.[1] ?? address;
  const local = (bare.split("@")[0] ?? "").toLowerCase();
  return first.length > 1 && local.startsWith(first);
}

/** How the reply bar names who you answer: a person by first name, anyone else in full. */
export function replyName(name: string, address: string): string {
  const full = (name || "").trim().replace(/\s+/g, " ");
  return looksLikePerson(full, address) ? full.split(" ")[0]! : full;
}

/** Stable tint per address so the same person keeps one colour everywhere. */
export function personTone(address: string): PersonTone {
  let hash = 0;
  for (const char of address.trim().toLowerCase()) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return PERSON_TONES[hash % PERSON_TONES.length]!;
}

export type ReaderView = "chat" | "page";

/** A message reads as chat bubbles unless its category opens as the sender's page. */
export function readerView(
  categories: readonly { id: string; view: ReaderView }[],
  message: { categoryId: string | null },
): ReaderView {
  return categories.find((category) => category.id === message.categoryId)?.view ?? "chat";
}
