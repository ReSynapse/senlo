import { z } from "zod";

export const MAX_MAIL_RECIPIENTS = 50;
export const MAX_RECIPIENT_LIST_LENGTH = 16384;
export const MAX_THREAD_HEADER_BYTES = 2048;
const MAX_RFC_MESSAGE_ID_BYTES = 998;
const address = z.email().max(320);

export class RecipientError extends Error {
  constructor(
    message: string,
    readonly code: "invalid" | "limit" = "invalid",
  ) {
    super(message);
    this.name = "RecipientError";
  }
}
export interface MailRecipients {
  to: string[];
  cc: string[];
  bcc: string[];
}
function invalid(): never {
  throw new RecipientError(
    "Use valid email addresses separated by commas or semicolons. Quote display names containing commas.",
  );
}
/** Tokenize separators only outside quoted display names and angle addresses. */
export function parseRecipientList(value: string): string[] {
  if (value.length > MAX_RECIPIENT_LIST_LENGTH)
    throw new RecipientError("The recipient list is too long.", "limit");
  // oxlint-disable-next-line no-control-regex -- reject header controls before tokenization.
  if (/[\x00-\x1f\x7f]/.test(value)) return invalid();
  if (!value.trim()) return [];
  const tokens: string[] = [];
  let start = 0,
    quoted = false,
    escaped = false,
    angle = false;
  for (let at = 0; at < value.length; at++) {
    const char = value[at]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quoted && char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (char === "<") {
      if (angle) return invalid();
      angle = true;
    } else if (char === ">") {
      if (!angle) return invalid();
      angle = false;
    } else if ((char === "," || char === ";") && !angle) {
      const token = value.slice(start, at).trim();
      if (!token) return invalid();
      tokens.push(token);
      start = at + 1;
    }
  }
  if (quoted || escaped || angle) return invalid();
  const last = value.slice(start).trim();
  if (!last) return invalid();
  tokens.push(last);
  const result = new Set<string>();
  for (const token of tokens) {
    let candidate = token;
    // Quotes in display names may themselves contain angle characters. Locate
    // the actual address brackets using the same quote/escape rules.
    let open = -1,
      close = -1,
      quote = false,
      escape = false;
    for (let at = 0; at < token.length; at++) {
      const char = token[at]!;
      if (escape) {
        escape = false;
        continue;
      }
      if (quote && char === "\\") {
        escape = true;
        continue;
      }
      if (char === '"') {
        quote = !quote;
        continue;
      }
      if (!quote && open === -1 && char === ":") return invalid();
      if (!quote && char === "<") {
        if (open !== -1) return invalid();
        open = at;
      }
      if (!quote && char === ">") {
        if (close !== -1 || open === -1) return invalid();
        close = at;
      }
    }
    if (open !== -1) {
      if (close < open || token.slice(close + 1).trim()) return invalid();
      candidate = token.slice(open + 1, close).trim();
    }
    candidate = candidate.toLowerCase();
    if (!address.safeParse(candidate).success) return invalid();
    result.add(candidate);
    if (result.size > MAX_MAIL_RECIPIENTS)
      throw new RecipientError(
        `Send to at most ${MAX_MAIL_RECIPIENTS} unique recipients across To, Cc and Bcc.`,
        "limit",
      );
  }
  return [...result];
}
export function parseMailRecipients(
  input: { to: string; cc?: string; bcc?: string },
  options: { requireTo?: boolean } = {},
): MailRecipients {
  const seen = new Set<string>();
  const unique = (value: string) =>
    parseRecipientList(value).filter((item) => {
      if (seen.has(item)) return false;
      seen.add(item);
      return true;
    });
  const to = unique(input.to),
    cc = unique(input.cc ?? ""),
    bcc = unique(input.bcc ?? "");
  if ((options.requireTo ?? true) && !to.length)
    throw new RecipientError("Add at least one valid To recipient before sending.");
  if (!seen.size) throw new RecipientError("Add at least one valid recipient before sending.");
  if (seen.size > MAX_MAIL_RECIPIENTS)
    throw new RecipientError(
      `Send to at most ${MAX_MAIL_RECIPIENTS} unique recipients across To, Cc and Bcc.`,
      "limit",
    );
  return { to, cc, bcc };
}

export interface ReplyRecipientSource {
  from: string;
  to: string;
  envelopeTo?: string | null;
  cc?: string;
  headerTo?: readonly string[];
  replyTo?: readonly string[];
  folder?: string;
  originFolder?: string;
}
function knownAddresses(values: readonly string[]) {
  return values.flatMap((value) => {
    try {
      return parseRecipientList(value);
    } catch (error) {
      if (error instanceof RecipientError && error.code === "limit") throw error;
      return [];
    }
  });
}
/**
 * Replies always leave from the chosen mailbox. When the source was delivered
 * to another address (a catch-all or alias), the reply reveals the mailbox, so
 * the composer says which address the recipient will see.
 */
export function replySenderNotice(
  source: Pick<ReplyRecipientSource, "envelopeTo" | "folder" | "originFolder"> | null | undefined,
  from: string,
) {
  const delivered = source?.envelopeTo?.trim().toLowerCase(),
    sender = from.trim();
  if (!source || !delivered || !sender || source.folder === "sent") return null;
  if (source.originFolder === "sent" || delivered === sender.toLowerCase()) return null;
  return `Replies come from ${sender}.`;
}
/** Bcc is deliberately absent from this input: replies never reveal it. */
export function replyRecipients(
  message: ReplyRecipientSource,
  ownedAddresses: readonly string[],
  replyAll = false,
): MailRecipients {
  const own = new Set(
      knownAddresses([...ownedAddresses, ...(message.envelopeTo ? [message.envelopeTo] : [])]),
    ),
    seen = new Set<string>();
  const keep = (values: readonly string[]) =>
    knownAddresses(values).filter((item) => {
      if (own.has(item) || seen.has(item)) return false;
      seen.add(item);
      return true;
    });
  const originalTo = message.headerTo?.length ? message.headerTo : [message.to];
  const sent = message.folder === "sent" || message.originFolder === "sent";
  const primary = sent ? originalTo : message.replyTo?.length ? message.replyTo : [message.from];
  let to = keep(replyAll && !sent ? [...primary, ...originalTo] : primary),
    cc: string[] = [];
  if (replyAll) {
    cc = keep([message.cc ?? ""]);
    // A self-sent incoming message can have only owned primary recipients.
    // Put the remaining visible recipient in To so the reply is sendable.
    if (!to.length && cc.length) to = [cc.shift()!];
  }
  if (to.length + cc.length > MAX_MAIL_RECIPIENTS)
    throw new RecipientError(
      `This conversation has more than ${MAX_MAIL_RECIPIENTS} visible recipients. Choose recipients before replying.`,
      "limit",
    );
  return { to, cc, bcc: [] };
}

const utf8 = new TextEncoder();
const atext = /^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~\u0080-\u{10ffff}]$/u;
// Obsolete quoted IDs/literals remain readable. UTF-8 extends atext/qtext/dtext
// (RFC 6532); their exact spelling is retained, without Unicode normalization.
const quotedLocal =
  // oxlint-disable-next-line no-control-regex -- reject ASCII controls while permitting printable UTF-8/FWS.
  /^"(?:[\x09\x20\x21\x23-\x5b\x5d-\x7e\u0080-\u{10ffff}]|\\[\x09\x20-\x7e\u0080-\u{10ffff}])*"$/u;
const literalDomain =
  // oxlint-disable-next-line no-control-regex -- RFC dtext plus obsolete quoted pairs/FWS and RFC 6532 UTF-8.
  /^\[(?:[\x09\x20\x21-\x5a\x5e-\x7e\u0080-\u{10ffff}]|\\[\x09\x20-\x7e\u0080-\u{10ffff}])*\]$/u;
function cfwsEnd(value: string, start: number) {
  let at = start;
  for (;;) {
    while (value[at] === " " || value[at] === "\t") at++;
    if (value[at] !== "(") return at;
    let depth = 1;
    for (at++; at < value.length && depth; at++) {
      if (value[at] === "\\") {
        if (++at >= value.length) return -1;
      } else if (value[at] === "(") depth++;
      else if (value[at] === ")") depth--;
    }
    if (depth) return -1;
  }
}
function delimitedEnd(value: string, start: number, closing: string) {
  for (let at = start + 1; at < value.length; at++) {
    if (value[at] === "\\") at++;
    else if (value[at] === closing) return at + 1;
  }
  return -1;
}
function validIdSide(value: string, local: boolean) {
  let at = cfwsEnd(value, 0);
  if (at < 0) return false;
  if (!local && value[at] === "[") {
    const end = delimitedEnd(value, at, "]");
    return (
      end >= 0 && literalDomain.test(value.slice(at, end)) && cfwsEnd(value, end) === value.length
    );
  }
  for (;;) {
    if (local && value[at] === '"') {
      const end = delimitedEnd(value, at, '"');
      if (end < 0 || !quotedLocal.test(value.slice(at, end))) return false;
      at = end;
    } else {
      const start = at;
      while (at < value.length) {
        const char = String.fromCodePoint(value.codePointAt(at)!);
        if (!atext.test(char)) break;
        at += char.length;
      }
      if (at === start) return false;
    }
    at = cfwsEnd(value, at);
    if (at < 0) return false;
    if (at === value.length) return true;
    if (value[at] !== ".") return false;
    at = cfwsEnd(value, at + 1);
    if (at < 0) return false;
  }
}
function validRfcId(value: string) {
  if (
    !value.startsWith("<") ||
    !value.endsWith(">") ||
    utf8.encode(value).length > MAX_RFC_MESSAGE_ID_BYTES
  )
    return false;
  // JS strings can contain lone UTF-16 surrogates; TextEncoder would silently
  // replace them. Such a token is not a well-formed UTF-8 message identity.
  for (const char of value) {
    const point = char.codePointAt(0)!;
    if (point >= 0xd800 && point <= 0xdfff) return false;
  }
  // oxlint-disable-next-line no-control-regex -- no CR/LF or non-whitespace ASCII controls inside a stored header token.
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(value)) return false;
  const inside = value.slice(1, -1);
  let quote = false,
    literal = false,
    escape = false,
    comment = 0,
    separator = -1;
  for (let at = 0; at < inside.length; at++) {
    const char = inside[at]!;
    if (escape) {
      escape = false;
      continue;
    }
    if ((quote || literal || comment) && char === "\\") {
      escape = true;
      continue;
    }
    if (comment) {
      if (char === "(") comment++;
      if (char === ")") comment--;
      continue;
    }
    if (!quote && !literal && char === "(") {
      comment = 1;
      continue;
    }
    if (!literal && char === '"') quote = !quote;
    if (!quote && char === "[") literal = true;
    if (!quote && char === "]") literal = false;
    if (!quote && !literal && char === "@") {
      if (separator !== -1) return false;
      separator = at;
    }
  }
  if (separator < 1 || quote || literal || escape || comment) return false;
  const local = inside.slice(0, separator),
    domain = inside.slice(separator + 1);
  return validIdSide(local, true) && validIdSide(domain, false);
}
/** Source fidelity: retain every valid unique source ID. Outbound limits apply
 * only when building new reply headers; original MIME remains authoritative.
 */
export function parseRfcMessageIds(input: string | readonly string[] | null | undefined): string[] {
  const result = new Set<string>();
  for (const value of typeof input === "string" ? [input] : (input ?? [])) {
    let start = -1,
      quote = false,
      literal = false,
      comment = 0,
      escape = false;
    for (let at = 0; at < value.length; at++) {
      const char = value[at]!;
      if (escape) {
        escape = false;
        continue;
      }
      if ((quote || literal || comment) && char === "\\") {
        escape = true;
        continue;
      }
      if (comment) {
        if (char === "(") comment++;
        if (char === ")") comment--;
        continue;
      }
      if (!quote && !literal && char === "(") {
        comment = 1;
        continue;
      }
      if (!literal && char === '"') {
        quote = !quote;
        continue;
      }
      if (quote) continue;
      if (start < 0) {
        if (char === "<") start = at;
        continue;
      }
      if (char === "[" && !literal) {
        literal = true;
        continue;
      }
      if (char === "]" && literal) {
        literal = false;
        continue;
      }
      if (char === ">" && !literal) {
        const candidate = value.slice(start, at + 1);
        if (validRfcId(candidate)) result.add(candidate);
        start = -1;
      }
    }
  }
  return [...result];
}
export interface ReplyThreadSource {
  rfcMessageId?: string | null;
  messageId?: string | null;
  source?: string;
  headersKnown?: boolean;
  folder?: string;
  originFolder?: string;
  references?: readonly string[];
  inReplyTo?: readonly string[];
}
function boundedThread(ids: readonly string[]) {
  let bytes = 0,
    start = ids.length;
  for (let at = ids.length - 1; at >= 0; at--) {
    const size = utf8.encode(ids[at]!).length + (start < ids.length ? 1 : 0);
    if (bytes + size > MAX_THREAD_HEADER_BYTES) break;
    bytes += size;
    start = at;
  }
  return ids.slice(start);
}
export function mailRfcMessageId(message: ReplyThreadSource): string | null {
  const explicit = parseRfcMessageIds(message.rfcMessageId);
  const legacyIncoming =
    message.source === "inbound" ||
    message.source === "import" ||
    (message.source === "native" && message.originFolder === "inbox");
  const fallback =
    legacyIncoming && message.headersKnown !== true ? parseRfcMessageIds(message.messageId) : [];
  return explicit.length === 1
    ? explicit[0]!
    : !explicit.length && fallback.length === 1
      ? fallback[0]!
      : null;
}
export function buildReplyThread(message: ReplyThreadSource) {
  const parent = mailRfcMessageId(message);
  const oldReply = parseRfcMessageIds(message.inReplyTo),
    oldReferences = parseRfcMessageIds(message.references);
  return outboundThreadHeaders({
    inReplyTo: parent ? [parent] : oldReply,
    references: [...new Set([...oldReferences, ...oldReply, ...(parent ? [parent] : [])])],
  });
}
/** A saved/imported draft already contains its reply headers. Bound those
 * values for sending without treating the draft itself as a replied-to parent.
 */
export function outboundThreadHeaders(message: {
  inReplyTo?: readonly string[];
  references?: readonly string[];
}) {
  return {
    inReplyTo: boundedThread(parseRfcMessageIds(message.inReplyTo)),
    references: boundedThread(parseRfcMessageIds(message.references)),
  };
}
