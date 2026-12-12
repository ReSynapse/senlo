import { createModel, effect, signal } from "@preact/signals-core";
import { errorMessage, type ApiClient } from "../api/client.ts";
import { sendCalendarMessage } from "../calendar-mail.ts";
import {
  confirmEventInvitations,
  eventGuestInput,
  prepareEventInvitations,
  putEventGuests,
} from "../contracts/calendar-invitations.ts";
import { getEvent, listMailboxes, type CalendarEvent } from "../contracts/mail.ts";

type GuestInput = { email: string; name: string; role: "required" | "optional" };

/**
 * The guests of one event and its invitations (ADR 0241). Changing the list
 * saves at once and sends nothing. Sending is a separate, explicit action: the
 * server prepares the invitation and the person's mailbox sends it.
 */
export const EventGuestsModel = createModel((api: ApiClient, eventId: string) => {
  const event = signal<CalendarEvent | null>(null),
    mailboxes = signal<{ id: string; address: string }[]>([]),
    mailboxId = signal(""),
    busy = signal(false),
    error = signal<string | null>(null),
    notice = signal(""),
    /** A guest removed after invitations went out, who can be told. */
    removedGuest = signal<string | null>(null);
  let closed = false;
  effect(() => () => {
    closed = true;
  });
  async function load() {
    try {
      const [loaded, boxes] = await Promise.all([
        api.call(getEvent, { params: { id: eventId } }),
        api.call(listMailboxes),
      ]);
      if (closed) return;
      event.value = loaded.event;
      mailboxes.value = boxes.mailboxes.map((box) => ({ id: box.id, address: box.address }));
      const organizer = loaded.event.meeting?.selfEmail;
      if (!mailboxId.peek())
        mailboxId.value =
          boxes.mailboxes.find((box) => box.address.toLowerCase() === organizer)?.id ??
          boxes.mailboxes[0]?.id ??
          "";
    } catch (caught) {
      if (!closed) error.value = errorMessage(caught);
    }
  }
  async function act(task: (current: CalendarEvent) => Promise<string>) {
    const current = event.peek();
    if (!current || busy.peek() || closed) return false;
    busy.value = true;
    error.value = null;
    notice.value = "";
    try {
      const message = await task(current);
      if (!closed) notice.value = message;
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
  async function save(current: CalendarEvent, guests: GuestInput[]) {
    const saved = await api.call(putEventGuests, {
      params: { id: eventId },
      body: { guests, revision: current.revision },
    });
    if (!closed) event.value = saved.event;
  }
  const kept = (current: CalendarEvent): GuestInput[] =>
    (current.guests ?? []).map(({ email, name, role }) => ({ email, name, role }));
  return {
    event,
    mailboxes,
    mailboxId,
    busy,
    error,
    notice,
    removedGuest,
    load,
    add(address: string) {
      const parsed = eventGuestInput.safeParse({ email: address.trim() });
      if (!parsed.success) {
        error.value = "Enter an email address.";
        return Promise.resolve(false);
      }
      return act(async (current) => {
        const guests = kept(current);
        if (!guests.some((guest) => guest.email === parsed.data.email))
          await save(current, [...guests, parsed.data]);
        return "";
      });
    },
    remove: (email: string) =>
      act(async (current) => {
        await save(
          current,
          kept(current).filter((guest) => guest.email !== email),
        );
        if (current.meeting?.role === "organizer" && current.meeting.sentSequence !== null)
          removedGuest.value = email;
        return "";
      }),
    /** Tells one removed guest the event no longer includes them. */
    cancelRemoved: () =>
      act(async (current) => {
        const guest = removedGuest.peek();
        if (!guest) return "";
        const prepared = await api.call(prepareEventInvitations, {
          params: { id: eventId },
          body: { kind: "cancel", mailboxId: mailboxId.peek(), revision: current.revision, guest },
        });
        const sent = await sendCalendarMessage(api, prepared.message);
        if (sent.state === "accepted") {
          removedGuest.value = null;
          return `Cancellation sent to ${guest}.`;
        }
        return sent.state === "unknown"
          ? "The cancellation may not have left. Check Sent; sending again never mails it twice."
          : "The cancellation could not be sent.";
      }),
    /** Sends the invitation or update (`request`), or the cancellation, to every guest. */
    send: (kind: "request" | "cancel") =>
      act(async (current) => {
        const prepared = await api.call(prepareEventInvitations, {
          params: { id: eventId },
          body: { kind, mailboxId: mailboxId.peek(), revision: current.revision },
        });
        if (!closed) event.value = prepared.event;
        const sent = await sendCalendarMessage(api, prepared.message);
        const what = kind === "cancel" ? "Cancellation" : "Invitations";
        if (sent.state === "unknown")
          return `${what} may not have left. Check Sent, then send again: nothing is mailed twice.`;
        if (sent.state === "failed")
          return sent.mailId
            ? `${what} could not be sent. The message is in Drafts.`
            : `${what} could not be sent.`;
        // Only an accepted send makes the event count as invited.
        const confirmed = await api.call(confirmEventInvitations, {
          params: { id: eventId },
          body: { kind, sequence: prepared.sequence, intentId: prepared.message.ids.intentId },
        });
        if (!closed) event.value = confirmed.event;
        return `${what} sent.`;
      }),
  };
});
export type EventGuestsModel = InstanceType<typeof EventGuestsModel>;
