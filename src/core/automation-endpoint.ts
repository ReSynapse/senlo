// "Call an endpoint", an automation action (ADR 0251, docs/automations.md):
// which addresses senlo will call, and the JSON it sends. Platform-free, so the
// web and mobile editors check an address the same way the Worker does.

/** Longest endpoint address an automation keeps. */
export const MAX_ENDPOINT_URL_LENGTH = 2000;
/** Plain-text body characters sent; longer bodies are cut and flagged. */
export const ENDPOINT_TEXT_LIMIT = 100_000;
/** Attempts per call before it is shown as failed (the first try included). */
export const ENDPOINT_MAX_ATTEMPTS = 5;
/** Each attempt waits this long for response headers. */
export const ENDPOINT_TIMEOUT_MS = 10_000;
/** The only event senlo sends today. */
export const ENDPOINT_EVENT = "mail.received";

/** Seconds before attempt `attempts + 1`: 30 s, 2 min, 10 min, then 1 hour. */
export function endpointRetryDelay(attempts: number) {
  return [30, 120, 600, 3600][Math.min(Math.max(attempts, 1), 4) - 1]!;
}

const LOCAL_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "intranet",
  "lan",
  "home",
  "corp",
  "home.arpa",
  "arpa",
  "test",
  "invalid",
  "example",
];
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const under = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/**
 * Why senlo refuses to call `value`, or null when it may. HTTPS only, a real
 * public host name: no IP addresses, no single-label, local or reserved
 * names, no user name or password in the address, and none of senlo's own
 * domains (`ownDomains`, with their subdomains), so an automation cannot call
 * senlo itself.
 */
export function endpointUrlProblem(value: string, ownDomains: readonly string[] = []) {
  const text = value.trim();
  if (!text) return "Enter the address to call.";
  if (text.length > MAX_ENDPOINT_URL_LENGTH) return "That address is too long.";
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return "Enter a full address, starting with https://.";
  }
  if (url.protocol !== "https:") return "The address must start with https://.";
  if (url.username || url.password) return "Leave the user name and password out of the address.";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  // "example.net.." or "localhost.." would slip past the suffix checks below.
  if (host.split(".").some((label) => !label)) return "Use a public host name.";
  if (!host || host.startsWith("[") || IPV4.test(host) || /^[0-9.]+$/.test(host))
    return "Use a host name, not an IP address.";
  if (!host.includes(".") || LOCAL_SUFFIXES.some((suffix) => under(host, suffix)))
    return "Use a public host name.";
  if (
    ownDomains
      .map((domain) => domain.trim().toLowerCase().replace(/\.$/, ""))
      .some((domain) => domain && under(host, domain))
  )
    return "An automation can’t call ReSynapse Mail itself.";
  return null;
}

/** "hooks.example.com" for a saved address; members see only this. */
export function endpointHost(value: string) {
  try {
    return new URL(value).host;
  } catch {
    return "";
  }
}

/** What one call sends: JSON with this shape, signed (docs/automations.md). */
export interface EndpointPayload {
  /** `mail.received` */
  type: typeof ENDPOINT_EVENT;
  /** The delivery ID: the same on every retry of one call. Use it to drop repeats. */
  id: string;
  /** When senlo first queued this call (ISO 8601). */
  createdAt: string;
  automation: { id: string; name: string };
  message: {
    id: string;
    /** Opens the message in senlo for someone signed in to the workspace. */
    url: string;
    /** The workspace mailbox that received it. */
    mailbox: string;
    /** The address the message was delivered to (a catch-all may differ from `mailbox`). */
    deliveredTo: string;
    receivedAt: string;
    from: { address: string; name: string };
    to: string[];
    cc: string[];
    subject: string;
    category: { id: string; name: string } | null;
    /** Plain text, at most `ENDPOINT_TEXT_LIMIT` characters. */
    text: string;
    textTruncated: boolean;
    /** Names, types and sizes only; never the file contents. */
    attachments: { name: string; type: string; size: number }[];
    /** DMARC for the From domain as Cloudflare reported it: `pass`, `fail`, `none` or `unknown`. */
    senderAuthentication: { dmarc: "pass" | "fail" | "none" | "unknown" };
  };
}

/** Cuts the body at the documented limit without splitting a surrogate pair. */
export function endpointText(text: string) {
  if (text.length <= ENDPOINT_TEXT_LIMIT) return { text, truncated: false };
  let end = ENDPOINT_TEXT_LIMIT;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return { text: text.slice(0, end), truncated: true };
}
