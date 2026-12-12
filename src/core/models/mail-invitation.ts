import { createModel, effect, signal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import { sendCalendarMessage } from "../calendar-mail.ts";
import {
  applyInvitation,
  getInvitation,
  respondToInvitation,
  type InvitationResponse,
  type InvitationView,
} from "../contracts/calendar-invitations.ts";

const ANSWERED: Record<InvitationResponse, string> = {
  accepted: "Accepted",
  tentative: "Answered maybe",
  declined: "Declined",
};

/**
 * The invitation in one open message (ADR 0240): what it says against the
 * calendar, and the person's actions on it. Answering saves the answer, then
 * sends the reply from the invited mailbox; a reply that could not be sent
 * stays in Drafts and the notice says so.
 */
export const MailInvitationModel = createModel(
  (api: ApiClient, mailId: string, timezone: string) => {
    const view = signal<InvitationView | null>(null),
      status = signal<"idle" | "loading" | "ready" | "error">("idle"),
      busy = signal(false),
      error = signal<string | null>(null),
      notice = signal("");
    let closed = false,
      inflight: AbortController | null = null;
    effect(() => () => {
      closed = true;
      inflight?.abort();
    });
    async function load() {
      inflight?.abort();
      const controller = new AbortController();
      inflight = controller;
      if (status.peek() === "idle") status.value = "loading";
      try {
        const result = await api.call(getInvitation, {
          params: { id: mailId },
          query: { timezone },
          signal: controller.signal,
        });
        if (closed || controller.signal.aborted) return;
        view.value = result.invitation;
        status.value = "ready";
      } catch (caught) {
        if (closed || controller.signal.aborted) return;
        error.value = errorMessage(caught);
        status.value = "error";
      }
    }
    async function act(task: (current: InvitationView) => Promise<string>) {
      const current = view.peek();
      if (!current || busy.peek() || closed) return false;
      busy.value = true;
      error.value = null;
      notice.value = "";
      try {
        const message = await task(current);
        if (closed) return false;
        notice.value = message;
        await load();
        return true;
      } catch (caught) {
        if (!closed) {
          error.value = errorMessage(caught);
          await load();
        }
        return false;
      } finally {
        busy.value = false;
      }
    }
    const reviewed = (current: InvitationView) => ({
      uid: current.uid,
      sequence: current.sequence,
      timezone,
    });
    return {
      view,
      status,
      busy,
      error,
      notice,
      load,
      respond: (response: InvitationResponse) =>
        act(async (current) => {
          const result = await api.call(respondToInvitation, {
            params: { id: mailId },
            body: { ...reviewed(current), response },
          });
          const done =
            response === "declined"
              ? ANSWERED[response]
              : `${ANSWERED[response]}; in your calendar`;
          if (!result.changed) return `${done}. Your answer did not change; no reply was sent.`;
          if (!result.reply)
            return current.selfEmail
              ? `${done}. No reply was sent: the sender could not be verified as the organizer.`
              : `${done}. No reply was sent: this address was not invited.`;
          const sent = await sendCalendarMessage(api, result.reply);
          if (sent.state === "accepted") return `${done}. Reply sent to the organizer.`;
          if (sent.state === "unknown")
            return `${done}. The reply may not have left. Check Sent; answering again never sends it twice.`;
          return sent.mailId
            ? `${done}. The reply could not be sent; it is in Drafts.`
            : `${done}. The reply could not be sent.`;
        }),
      apply: () =>
        act(async (current) => {
          await api.call(applyInvitation, { params: { id: mailId }, body: reviewed(current) });
          if (current.occurrenceOnly)
            return current.method === "cancel"
              ? "That date was removed."
              : "That date was updated.";
          return current.method === "cancel" ? "Marked as cancelled." : "Answer recorded.";
        }),
    };
  },
);
export type MailInvitationModel = InstanceType<typeof MailInvitationModel>;
