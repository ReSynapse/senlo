import { MAX_CONTACT_SUGGESTIONS, type Contact } from "./contracts/contacts.ts";

/** A stored message reduced to the people on it. */
export interface CorrespondenceRow {
  /** `inbox` rows name their sender; `sent` rows their recipients. */
  direction: "received" | "sent";
  from: string;
  senderName: string;
  /** Sent rows: the recipient lists as typed (names kept) and canonical To addresses. */
  to: string;
  cc: string;
  headerTo: readonly string[];
  receivedAt: string;
}

const DAY = 24 * 60 * 60 * 1000;
const plainAddress = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

/** Splits a recipient list on commas/semicolons outside quotes and angle brackets. */
function recipientTokens(value: string) {
  const tokens: string[] = [];
  let start = 0,
    quoted = false,
    angle = false;
  for (let at = 0; at < value.length; at++) {
    const char = value[at]!;
    if (quoted && char === "\\") at++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === "<") angle = true;
    else if (!quoted && char === ">") angle = false;
    else if (!quoted && !angle && (char === "," || char === ";")) {
      tokens.push(value.slice(start, at));
      start = at + 1;
    }
  }
  tokens.push(value.slice(start));
  return tokens.map((token) => token.trim()).filter(Boolean);
}

function cleanName(value: string, address: string) {
  const name = value
    // oxlint-disable-next-line no-control-regex -- stored names are untrusted header text.
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return name.toLowerCase() === address ? "" : name;
}

/** Tolerant: `Name <a@b>`, `"Last, First" <a@b>` or `a@b`; anything else is skipped. */
export function recipientEntries(value: string): Contact[] {
  const entries: Contact[] = [];
  for (const token of recipientTokens(value)) {
    const open = token.lastIndexOf("<"),
      close = token.lastIndexOf(">");
    const address = (open >= 0 && close > open ? token.slice(open + 1, close) : token)
      .trim()
      .toLowerCase();
    if (address.length > 320 || !plainAddress.test(address)) continue;
    let name = open >= 0 ? token.slice(0, open).trim() : "";
    if (name.startsWith('"') && name.endsWith('"') && name.length > 1)
      name = name.slice(1, -1).replace(/\\(.)/g, "$1");
    entries.push({ name: cleanName(name, address), address });
  }
  return entries;
}

/**
 * Ranks the people in recent correspondence for a typed query: each message
 * adds a weight that halves every month, and people you wrote to count double.
 * Matches on a word start of the name or address come first.
 */
export function rankContacts(
  rows: readonly CorrespondenceRow[],
  query: string,
  ownAddresses: readonly string[],
  now = Date.now(),
  limit = MAX_CONTACT_SUGGESTIONS,
): Contact[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const own = new Set(ownAddresses.map((address) => address.trim().toLowerCase()));
  const people = new Map<string, { name: string; nameAt: string; score: number }>();
  const add = (entry: Contact, at: string, weight: number) => {
    if (own.has(entry.address)) return;
    const time = Date.parse(at);
    const age = Number.isFinite(time) ? Math.max(0, now - time) / DAY : 365;
    const score = weight * 0.5 ** (age / 30);
    const person = people.get(entry.address);
    if (!person) {
      people.set(entry.address, { name: entry.name, nameAt: at, score });
      return;
    }
    person.score += score;
    // The latest non-empty name wins.
    if (entry.name && (!person.name || at > person.nameAt)) {
      person.name = entry.name;
      person.nameAt = at;
    }
  };
  for (const row of rows) {
    if (row.direction === "received")
      for (const entry of recipientEntries(row.from))
        add({ ...entry, name: cleanName(row.senderName, entry.address) }, row.receivedAt, 1);
    else {
      const typed = recipientEntries(`${row.to},${row.cc}`);
      const names = new Map(typed.map((entry) => [entry.address, entry.name]));
      const addresses = new Set([
        ...row.headerTo.map((address) => address.trim().toLowerCase()),
        ...typed.map((entry) => entry.address),
      ]);
      for (const address of addresses)
        if (plainAddress.test(address))
          add({ name: names.get(address) ?? "", address }, row.receivedAt, 2);
    }
  }
  const words = (value: string) => value.toLowerCase().split(/[\s.@_+\-"']+/);
  const ranked: { contact: Contact; prefix: boolean; score: number }[] = [];
  for (const [address, person] of people) {
    const name = person.name.toLowerCase();
    if (!address.includes(needle) && !name.includes(needle)) continue;
    const prefix =
      address.startsWith(needle) ||
      name.startsWith(needle) ||
      [...words(name), ...words(address)].some((word) => word.startsWith(needle));
    ranked.push({ contact: { name: person.name, address }, prefix, score: person.score });
  }
  ranked.sort(
    (a, b) =>
      Number(b.prefix) - Number(a.prefix) ||
      b.score - a.score ||
      a.contact.address.localeCompare(b.contact.address),
  );
  return ranked.slice(0, limit).map((item) => item.contact);
}

/** The recipient being typed at `caret`: the text between the separators around it. */
export function recipientToken(value: string, caret = value.length) {
  let start = 0,
    quoted = false,
    angle = false;
  for (let at = 0; at < caret && at < value.length; at++) {
    const char = value[at]!;
    if (quoted && char === "\\") at++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === "<") angle = true;
    else if (!quoted && char === ">") angle = false;
    else if (!quoted && !angle && (char === "," || char === ";")) start = at + 1;
  }
  let end = caret;
  while (end < value.length && value[end] !== "," && value[end] !== ";") end++;
  const text = value.slice(start, end).trim();
  return { start, end, text };
}

/** `Name <address>` as the recipient parser reads it, quoting names that need it. */
export function formatContact(contact: Contact) {
  const name = contact.name.trim();
  if (!name) return contact.address;
  return /[",;<>@:()[\]\\]/.test(name)
    ? `"${name.replace(/["\\]/g, "\\$&")}" <${contact.address}>`
    : `${name} <${contact.address}>`;
}

/** Replaces the token being typed with the chosen person and leaves the caret after ", ". */
export function insertContact(value: string, caret: number, contact: Contact) {
  const { start, end } = recipientToken(value, caret);
  const before = value.slice(0, start).trimEnd(),
    after = value.slice(end).replace(/^[,;]\s*/, "");
  const lead = before ? `${before} ` : "";
  const inserted = `${lead}${formatContact(contact)}, `;
  return { value: `${inserted}${after}`, caret: inserted.length };
}

/** Addresses already in a recipient list, so suggestions can skip them. */
export function listedAddresses(value: string) {
  return new Set(recipientEntries(value).map((entry) => entry.address));
}
