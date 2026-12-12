/**
 * The search box's small operator syntax. `from:`, `to:`, `subject:`,
 * `has:attachment`, `is:unread`, `is:starred`, `before:YYYY-MM-DD` and
 * `after:YYYY-MM-DD` become list filters; values may be quoted
 * (`from:"Nina Patel"`). Everything else, including unknown or malformed
 * operators, stays free text and is matched literally, as before.
 */
export interface MailSearch {
  /** The words left over, matched as one literal phrase. */
  text: string;
  from?: string;
  to?: string;
  subject?: string;
  hasAttachment?: true;
  unread?: true;
  starred?: true;
  /** `YYYY-MM-DD`: mail received on or after this day. */
  after?: string;
  /** `YYYY-MM-DD`: mail received before this day. */
  before?: string;
}

/** One line each, for the search box's help tip. */
export const MAIL_SEARCH_OPERATORS = [
  "from:nina",
  "to:billing",
  'subject:"weekly plan"',
  "has:attachment",
  "is:unread",
  "is:starred",
  "after:2026-01-31",
  "before:2026-02-28",
] as const;

const TEXT_KEYS = new Set(["from", "to", "subject"]);
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day, so `2026-02-30` stays free text instead of rolling over. */
function validDay(value: string) {
  const match = DAY.exec(value);
  if (!match) return false;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** Splits on whitespace outside double quotes; a token keeps its quotes. */
function tokens(input: string) {
  const out: string[] = [];
  let current = "",
    quoted = false;
  for (const char of input) {
    if (char === '"') quoted = !quoted;
    if (!quoted && /\s/.test(char)) {
      if (current) out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  if (current) out.push(current);
  return out;
}

/** Strips one pair of surrounding quotes; an unclosed quote keeps what follows it. */
function unquote(value: string) {
  if (!value.startsWith('"')) return value;
  return value.endsWith('"') && value.length > 1 ? value.slice(1, -1) : value.slice(1);
}

export function parseMailSearch(input: string): MailSearch {
  const result: MailSearch = { text: "" };
  const words: string[] = [];
  let found = false;
  for (const token of tokens(input)) {
    const colon = token.indexOf(":");
    const key = colon > 0 ? token.slice(0, colon).toLowerCase() : "";
    const value = colon > 0 ? unquote(token.slice(colon + 1)).trim() : "";
    if (TEXT_KEYS.has(key) && value) {
      result[key as "from" | "to" | "subject"] = value;
      found = true;
    } else if (key === "has" && value.toLowerCase() === "attachment") {
      result.hasAttachment = true;
      found = true;
    } else if (key === "is" && value.toLowerCase() === "unread") {
      result.unread = true;
      found = true;
    } else if (key === "is" && value.toLowerCase() === "starred") {
      result.starred = true;
      found = true;
    } else if ((key === "after" || key === "before") && validDay(value)) {
      result[key] = value;
      found = true;
    } else words.push(token);
  }
  // Without operators the text is exactly what was typed, as before.
  result.text = found ? words.join(" ") : input;
  return result;
}

/** The first instant of a `YYYY-MM-DD` day in the device's time zone. */
function startOfDay(day: string) {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(y, m - 1, d).getTime();
}

/** List query parameters for a parsed search (`GET /api/mail`). */
export function mailSearchQuery(search: MailSearch) {
  return {
    ...(search.text.trim() ? { q: search.text } : {}),
    ...(search.from ? { from: search.from } : {}),
    ...(search.to ? { to: search.to } : {}),
    ...(search.subject ? { subject: search.subject } : {}),
    ...(search.hasAttachment ? { hasAttachment: "true" as const } : {}),
    ...(search.unread ? { unread: "true" as const } : {}),
    ...(search.starred ? { starred: "true" as const } : {}),
    // The server compares strictly, so "after" starts a millisecond before the day.
    ...(search.after ? { after: new Date(startOfDay(search.after) - 1).toISOString() } : {}),
    ...(search.before ? { before: new Date(startOfDay(search.before)).toISOString() } : {}),
  };
}
