import type { Mail } from "../../core/contracts/mail.ts";

export function MailHeaders({
  message,
  ownAddress,
  counterparts = [],
}: {
  message: Mail;
  /** The reader's only address: mail sent just to it needs no recipients line. */
  ownAddress?: string;
  /** Who you are talking to in this conversation: your mail to just them needs none either. */
  counterparts?: readonly string[];
}) {
  const ownCopy = message.originFolder === "drafts" || message.originFolder === "sent";
  const to =
    message.headersKnown && message.originFolder !== "drafts"
      ? (message.headerTo ?? []).join(", ") || "No To header"
      : message.to || "Not set";
  const toYou =
    !ownCopy &&
    !message.cc &&
    Boolean(ownAddress) &&
    to.toLowerCase() === ownAddress!.toLowerCase();
  const toThem =
    message.originFolder === "sent" &&
    !message.cc &&
    !message.bcc &&
    !to.includes(",") &&
    counterparts.includes(addressOf(to));
  // Mail to you alone, or yours to the one person replying, is the usual case: the
  // conversation already says who it is between.
  if (toYou || toThem) return null;
  return (
    <section aria-label="Message recipients" class="message-headers">
      <p>To: {to}</p>
      {message.cc ? <p>CC: {message.cc}</p> : null}
      {ownCopy && message.bcc ? <p>BCC (your copy only): {message.bcc}</p> : null}
    </section>
  );
}

function addressOf(recipient: string) {
  return (/<([^>]+)>/.exec(recipient)?.[1] ?? recipient).trim().toLowerCase();
}
