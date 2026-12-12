// List-Unsubscribe (RFC 2369) and one-click unsubscribe (RFC 8058): what a
// newsletter offers, read once from its headers on arrival. Platform-free, so
// the Worker stores the same shape the reader shows.
import { z } from "zod";
import { endpointUrlProblem } from "./automation-endpoint.ts";

/** Longest unsubscribe address kept; longer ones are ignored. */
export const MAX_UNSUBSCRIBE_URL_LENGTH = 2000;
/** The only body RFC 8058 defines for a one-click POST. */
export const ONE_CLICK_BODY = "List-Unsubscribe=One-Click";

const httpsUrl = z
  .string()
  .max(MAX_UNSUBSCRIBE_URL_LENGTH)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password && Boolean(url.hostname);
    } catch {
      return false;
    }
  });

/** What a message offers. `oneClick` means the server can POST `url` for you. */
export const mailUnsubscribeSchema = z.object({
  url: httpsUrl.nullable(),
  mailto: z.object({ address: z.email().max(320), subject: z.string().max(200) }).nullable(),
  oneClick: z.boolean(),
});
export type MailUnsubscribe = z.infer<typeof mailUnsubscribeSchema>;

const oneLine = (value: string) => value.replace(/[\r\n\t]+/g, " ").trim();

function mailto(uri: string): MailUnsubscribe["mailto"] {
  const [target = "", query = ""] = uri.slice("mailto:".length).split("?", 2);
  let address: string, subject: string;
  try {
    address = decodeURIComponent(target).trim().toLowerCase();
    subject = oneLine(decodeURIComponent(new URLSearchParams(query).get("subject") ?? ""));
  } catch {
    return null;
  }
  // One recipient only: "a@x,b@y" is not an unsubscribe address.
  if (!z.email().max(320).safeParse(address).success) return null;
  return { address, subject: subject.slice(0, 200) || "Unsubscribe" };
}

/**
 * Reads the first `List-Unsubscribe` value: its first HTTPS address and its
 * first mailto address, each in angle brackets. Plain HTTP and other schemes
 * are ignored. One-click needs the HTTPS address on a public host name and
 * the exact `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. Returns null when the
 * message offers nothing usable.
 */
export function parseListUnsubscribe(
  header: string | null | undefined,
  post: string | null | undefined,
): MailUnsubscribe | null {
  if (!header) return null;
  let url: string | null = null,
    address: MailUnsubscribe["mailto"] = null;
  for (const match of oneLine(header).matchAll(/<([^<>]*)>/g)) {
    const uri = match[1]!.replace(/\s+/g, "");
    if (!url && /^https:/i.test(uri) && httpsUrl.safeParse(uri).success) url = uri;
    else if (!address && /^mailto:/i.test(uri)) address = mailto(uri);
  }
  if (!url && !address) return null;
  // The server only POSTs to a public host name, never an IP or local name.
  const oneClick =
    url !== null &&
    oneLine(post ?? "").toLowerCase() === ONE_CLICK_BODY.toLowerCase() &&
    !endpointUrlProblem(url);
  return { url, mailto: address, oneClick };
}

/** Headers as postal-mime reports them (lower- or mixed-case keys). */
export function listUnsubscribeFromHeaders(headers: readonly { key: string; value: string }[]) {
  const first = (name: string) =>
    headers.find((header) => header.key.toLowerCase() === name)?.value;
  return parseListUnsubscribe(first("list-unsubscribe"), first("list-unsubscribe-post"));
}

/** What the reader's Unsubscribe does: the server's one-click request, the
 * sender's page in a new tab, or a new message to the list's address. */
export function unsubscribeMethod(value: MailUnsubscribe | null | undefined) {
  if (!value) return null;
  if (value.oneClick && value.url) return "one-click" as const;
  if (value.url) return "link" as const;
  if (value.mailto) return "mailto" as const;
  return null;
}
