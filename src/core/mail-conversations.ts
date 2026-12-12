import type { Mail } from "./contracts/mail.ts";
import { MAX_MAIL_RECIPIENTS, parseRecipientList } from "./mail-recipients.ts";

export type ConversationHeaders = Pick<
  Mail,
  "from" | "to" | "cc" | "headerTo" | "envelopeTo" | "headersKnown" | "isDemo"
>;

/** Visible participants only. BCC and Reply-To routing never expand an audience. */
export function conversationAudience(
  message: ConversationHeaders,
  mailboxAddress?: string,
): string[] | null {
  if (!message.headersKnown && !message.isDemo) return null;
  try {
    const from = parseRecipientList(message.from);
    if (from.length !== 1) return null;
    const to = message.headerTo?.length ? message.headerTo.join(", ") : message.to;
    const alias = message.envelopeTo?.toLowerCase();
    const participants = [
      ...new Set(
        [...from, ...parseRecipientList(to), ...parseRecipientList(message.cc || "")].map(
          (address) =>
            mailboxAddress && alias === address ? mailboxAddress.toLowerCase() : address,
        ),
      ),
    ].sort();
    return participants.length <= MAX_MAIL_RECIPIENTS + 1 ? participants : null;
  } catch {
    return null;
  }
}

export function audienceChange(
  current: readonly string[] | null,
  proposal: { from: string; to: string; cc: string },
) {
  const next = conversationAudience({ ...proposal, headersKnown: true, isDemo: false });
  if (!current || !next) return "unknown" as const;
  if (JSON.stringify([...current].sort()) === JSON.stringify(next)) return "same" as const;
  return next.length === 2 ? ("direct" as const) : ("group" as const);
}
