/** Google Takeout writes each message's Gmail labels into an `X-Gmail-Labels`
 * header. Labels are source evidence: system labels choose the folder and
 * read/star state; every label, including user labels and Gmail categories,
 * is retained as a source label. Nothing here creates senlo categories.
 * `archive` is source evidence: mail Gmail kept out of its inbox lands in
 * Inbox, marked read (ADR 0250). */

export interface GmailMapping {
  folder: "inbox" | "sent" | "drafts" | "archive" | "trash" | "spam";
  originFolder: "inbox" | "sent" | "drafts";
  unread: boolean;
  starred: boolean;
  labels: string[];
  notes: string[];
}

function decodeWord(charset: string, encoding: string, text: string) {
  let bytes: Uint8Array;
  if (encoding.toUpperCase() === "B") {
    const binary = atob(text.replace(/[^A-Za-z0-9+/=]/g, ""));
    bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } else {
    const raw = text
      .replaceAll("_", " ")
      .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
    bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0) & 0xff);
  }
  return new TextDecoder(charset.split("*")[0]!.toLowerCase()).decode(bytes);
}
/** RFC 2047 encoded words; undecodable input stays as written. */
export function decodeHeaderWords(value: string) {
  return value
    .replace(/\?=\s+=\?/g, "?==?")
    .replace(/=\?([^?\s]+)\?([BbQq])\?([^?]*)\?=/g, (word, charset: string, kind, text: string) => {
      try {
        return decodeWord(charset, kind, text);
      } catch {
        return word;
      }
    });
}
/** The unfolded value of one top-level header, or null. */
export function topHeader(headers: string, name: string) {
  const unfolded = headers.replace(/\r?\n[ \t]+/g, " ");
  const match = unfolded.match(new RegExp(`^${name}:[ \\t]*(.*)$`, "im"));
  return match ? match[1]!.trim() : null;
}
export function splitGmailLabels(value: string) {
  const labels: string[] = [];
  let current = "",
    quoted = false;
  for (const char of value) {
    if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) {
      labels.push(current);
      current = "";
    } else current += char;
  }
  labels.push(current);
  return labels.map((label) => decodeHeaderWords(label.trim())).filter(Boolean);
}

// English names as Takeout writes them, plus German names seen in real exports.
const system = {
  inbox: ["inbox", "posteingang"],
  sent: ["sent", "gesendet"],
  drafts: ["drafts", "draft"],
  spam: ["spam"],
  trash: ["trash"],
  archived: ["archived"],
  starred: ["starred"],
  unread: ["unread", "ungelesen"],
  chat: ["chat"],
} as const;
export function gmailMapping(labels: readonly string[]): GmailMapping {
  const names = new Set(labels.map((label) => label.toLowerCase()));
  const has = (kind: keyof typeof system) => system[kind].some((name) => names.has(name));
  const notes: string[] = [];
  const originFolder = has("drafts") ? "drafts" : has("sent") ? "sent" : "inbox";
  const folder = has("trash")
    ? "trash"
    : originFolder === "drafts"
      ? "drafts"
      : has("spam") && originFolder === "inbox"
        ? "spam"
        : originFolder === "sent"
          ? "sent"
          : has("inbox")
            ? "inbox"
            : "archive";
  if (has("spam"))
    notes.push(
      originFolder === "inbox"
        ? "Gmail's Spam label keeps this in Spam as historical state."
        : "Gmail's Spam label conflicts with Sent/Drafts; the message's own role wins.",
    );
  if (has("chat")) notes.push("Gmail chat transcript; it lands in Inbox, marked read.");
  return {
    folder: has("chat") && folder !== "trash" ? "archive" : folder,
    originFolder,
    unread: has("unread"),
    starred: has("starred"),
    labels: [...labels],
    notes,
  };
}
