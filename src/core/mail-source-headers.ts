import type { Address, Email } from "postal-mime";
import { z } from "zod";
import { parseRfcMessageIds } from "./mail-recipients.ts";

const MAX_HEADER_BYTES = 256 * 1024;
const unknownHeaders = () => ({
  cc: "",
  bcc: "",
  headerTo: [] as string[],
  replyTo: [] as string[],
  rfcMessageId: null as string | null,
  inReplyTo: [] as string[],
  references: [] as string[],
  headersKnown: false,
});
function addresses(values: readonly Address[] | undefined) {
  const output: string[] = [],
    seen = new Set<string>();
  for (const address of values ?? []) {
    for (const item of address.group ?? [address]) {
      const normalized = item.address?.trim().toLowerCase();
      if (!normalized || !z.email().max(320).safeParse(normalized).success)
        throw new Error("A source address cannot be safely normalized.");
      if (!seen.has(normalized)) {
        seen.add(normalized);
        output.push(normalized);
      }
    }
  }
  return output;
}
/** Source lists are not subject to the outbound provider's 50-recipient cap.
 * The exact original remains authoritative for unsupported/oversized headers.
 */
export function extractMailHeaders(parsed: Email) {
  try {
    const ids = (name: string) =>
      parseRfcMessageIds(
        parsed.headers
          .filter((header) => header.key.toLowerCase() === name)
          .map((header) => header.value),
      );
    const own = ids("message-id");
    const headers = {
      cc: addresses(parsed.cc).join(", "),
      bcc: addresses(parsed.bcc).join(", "),
      headerTo: addresses(parsed.to),
      replyTo: addresses(parsed.replyTo),
      rfcMessageId: own.length === 1 ? own[0]! : null,
      inReplyTo: ids("in-reply-to"),
      references: ids("references"),
      headersKnown: true,
    };
    if (new TextEncoder().encode(JSON.stringify(headers)).length > MAX_HEADER_BYTES)
      return unknownHeaders();
    return headers;
  } catch {
    return unknownHeaders();
  }
}
