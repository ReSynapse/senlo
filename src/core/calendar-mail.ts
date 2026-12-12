import { ApiError, type ApiClient } from "./api/client.ts";
import { uploadAttachment } from "./contracts/attachments.ts";
import type { CalendarMessage } from "./contracts/calendar-invitations.ts";
import { createDraft, getMail, sendDraft } from "./contracts/mail.ts";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** Base64 of UTF-8 text without platform helpers. */
export function base64Text(text: string) {
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]!,
      b = bytes[index + 1],
      c = bytes[index + 2];
    out +=
      ALPHABET[a >> 2]! +
      ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)]! +
      (b === undefined ? "=" : ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)]!) +
      (c === undefined ? "=" : ALPHABET[c & 63]!);
  }
  return out;
}

export interface CalendarSendResult {
  /** The saved draft; null when not even the draft could be saved. */
  mailId: string | null;
  /**
   * - `accepted`: the provider took the message.
   * - `unknown`: it may or may not have left; the mailbox's send recovery shows
   *   and settles it. Nothing may be sent again until then.
   * - `failed`: it did not leave; the draft (when there is one) stays in Drafts.
   */
  state: "accepted" | "unknown" | "failed";
}

/**
 * Sends an invitation, update, cancellation or reply from the person's own
 * mailbox through the ordinary path (ADR 0241): save a draft, attach
 * `invite.ics`, send that exact revision. Budgets, suspension, sending stop and
 * uncertain-delivery recovery apply as for any message.
 *
 * Every step uses the request identity the server gave this message, so doing
 * it again reuses the same draft, the same file and the same send attempt: a
 * retry can never mail the guests twice or leave a second draft.
 */
export async function sendCalendarMessage(
  api: ApiClient,
  message: CalendarMessage,
): Promise<CalendarSendResult> {
  let mailId: string | null = null,
    sending = false;
  try {
    const draft = await api.call(createDraft, {
      body: {
        requestId: message.ids.requestId,
        mailboxId: message.mailboxId,
        to: message.to,
        cc: "",
        bcc: "",
        subject: message.subject,
        text: message.text,
        replyToId: message.replyToId,
      },
    });
    mailId = draft.message.id;
    // A draft already sending or sent (an earlier try) is never sent again.
    if (draft.message.folder !== "drafts" || draft.message.deliveryState !== "idle")
      return {
        mailId,
        state: draft.message.folder === "sent" ? "accepted" : "unknown",
      };
    await api.call(uploadAttachment, {
      params: { id: mailId },
      body: {
        filename: "invite.ics",
        type: "text/calendar",
        content: base64Text(message.ics),
        uploadId: message.ids.uploadId,
      },
    });
    // Attaching the file advanced the draft; send exactly what is stored now.
    const current = await api.call(getMail, { params: { id: mailId } });
    sending = true;
    const sent = await api.call(sendDraft, {
      params: { id: mailId },
      body: { intentId: message.ids.intentId, revision: current.message.sendRevision },
    });
    const state = sent.attempt.state;
    return {
      mailId,
      state: state === "accepted" ? "accepted" : state === "not_accepted" ? "failed" : "unknown",
    };
  } catch (error) {
    // The server refusing the send (limits, suspension, a changed draft) means
    // nothing left. Only a lost answer to the send itself is unknown.
    const refused = error instanceof ApiError && error.code !== "network_error";
    return { mailId, state: sending && !refused ? "unknown" : "failed" };
  }
}
