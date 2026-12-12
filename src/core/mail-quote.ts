import { plainTextOf } from "./mail-text.ts";

/** Reply attribution lines such as "On Sat, 31 Oct … wrote:" or Dutch
 * "Op za 31 okt … schreef Alex <alex@platform.test>:" and Apple Mail's
 * "Op 26 nov 2026 om 16:50 heeft alex@platform.test het volgende geschreven:". */
export const QUOTE_ATTRIBUTION =
  /^\s*(on|op|am|le|el|il)\s.*\b(wrote|schreef|geschreven|schrieb|geschrieben|a écrit|escribió|ha scritto)\b.*:\s*$/i;

const quoted = (line: string) => /^\s*>/.test(line);
const blank = (line: string) => !line.trim();
const historyHeader = (lines: string[], at: number) =>
  /^-{2,}\s*Original Message\s*-{2,}\s*$/i.test(lines[at]!) ||
  (/^From:\s/i.test(lines[at]!) &&
    lines.slice(at + 1, at + 4).some((line) => /^(Sent|Date):\s/i.test(line)) &&
    lines.slice(at + 1, at + 6).some((line) => /^Subject:/i.test(line)));

/** Splits a plain-text reply from the earlier mail it quotes at the end.
 * The reader already shows earlier messages as their own bubbles. Only a
 * trailing quote is split: inline answers between quotes and quote-only
 * messages stay whole, so no reply text is ever hidden. */
export function splitQuotedReply(text: string): { reply: string; quote: string } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let cut = -1;
  // An Outlook-style header block quotes without ">" markers; everything after it is history.
  // A forwarded message's headers are its content, not history.
  for (let at = 0; at < lines.length; at++) {
    if (/^(-+\s*Forwarded message\s*-+|Begin forwarded message:)\s*$/i.test(lines[at]!)) break;
    if (historyHeader(lines, at)) {
      cut = at > 0 && /^_{8,}\s*$/.test(lines[at - 1]!) ? at - 1 : at;
      break;
    }
  }
  if (cut < 0) {
    let start = lines.length;
    while (start > 0 && (quoted(lines[start - 1]!) || blank(lines[start - 1]!))) start--;
    if (!lines.slice(start).some(quoted)) return { reply: text, quote: "" };
    // Gmail wraps a long attribution over two lines; take both.
    let head = start;
    while (head > 0 && blank(lines[head - 1]!)) head--;
    if (head > 0 && QUOTE_ATTRIBUTION.test(lines[head - 1]!)) start = head - 1;
    else if (head > 1 && QUOTE_ATTRIBUTION.test(`${lines[head - 2]} ${lines[head - 1]}`))
      start = head - 2;
    cut = start;
  }
  const reply = lines.slice(0, cut).join("\n").trimEnd();
  if (!reply.trim()) return { reply: text, quote: "" };
  return { reply, quote: lines.slice(cut).join("\n").trim() };
}

/** A collapsed message's first words: each paragraph and list item on its own line,
 * wrapped lines joined with a space, so a preview keeps the shape the sender wrote. */
export function previewText(text: string) {
  return plainTextOf(splitQuotedReply(text).reply)
    .trim()
    .split(/\n\s*\n|\n(?=\s*(?:[-*•]|\d+[.)])\s)/)
    .map((part) => part.replace(/\s*\n\s*/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, 280);
}
