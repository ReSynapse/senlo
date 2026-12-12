import type { Mail } from "./contracts/mail.ts";

/** A forward's draft fields; the web composer and the MCP forward tool share it. */
export interface ForwardComposition {
  mailboxId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  text: string;
  replyToId: null;
}

/** A new message carrying another one's text below a forwarded-message header. The
 * platform copies the original's files once the forward is saved
 * (`AttachmentsModel.carryForward`). */
export function forwardComposition(
  message: Pick<Mail, "mailboxId" | "from" | "senderName" | "to" | "cc" | "subject" | "text"> & {
    receivedAt: string;
  },
  mailboxes: readonly { id: string; address: string }[],
): ForwardComposition {
  const from = message.senderName ? `${message.senderName} <${message.from}>` : message.from;
  const own = new Set(mailboxes.map((box) => box.address.toLowerCase()));
  // Mail that went only to you needs no To line; anyone else's recipients stay.
  const onlyYou = !message.cc && own.has(message.to.trim().toLowerCase());
  const received = new Date(message.receivedAt);
  // An unparseable stored date is shown as stored rather than throwing.
  const date = Number.isNaN(received.getTime())
    ? message.receivedAt
    : new Intl.DateTimeFormat("en", {
        weekday: "short",
        month: "short",
        day: "numeric",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(received);
  const header = [
    "---------- Forwarded message ---------",
    `From: ${from}`,
    `Date: ${date}`,
    `Subject: ${message.subject}`,
    ...(onlyYou ? [] : [`To: ${message.to}`]),
    ...(message.cc ? [`Cc: ${message.cc}`] : []),
  ].join("\n");
  return {
    mailboxId: mailboxes.some((box) => box.id === message.mailboxId)
      ? message.mailboxId
      : mailboxes[0]?.id || "",
    to: "",
    cc: "",
    bcc: "",
    subject: `Fwd: ${message.subject.replace(/^(Fwd?|Fw):\s*/i, "")}`,
    text: `\n\n${header}\n\n${message.text}`,
    replyToId: null,
  };
}
