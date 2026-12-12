import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { eventSchema } from "./mail.ts";

/** Invitations received in and sent as mail (ADR 0240, 0241). */
import { eventGuest, eventGuestInput, participation, MAX_EVENT_GUESTS } from "./calendar-guests.ts";
export * from "./calendar-guests.ts";

const person = z.object({ email: z.string(), name: z.string() });
export const invitationResponse = z.enum(["accepted", "tentative", "declined"]);
export type InvitationResponse = z.infer<typeof invitationResponse>;

const params = z.object({ id: z.string().min(1).max(64) });
const zone = z.string().trim().min(1).max(100);

/** What a message's calendar part says, compared with the calendar. */
export const invitationView = z.object({
  method: z.enum(["request", "cancel", "reply", "other"]),
  uid: z.string(),
  sequence: z.number().int().min(0),
  title: z.string(),
  /** Instants; for an all-day event, midnights in `timezone`. */
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  timezone: z.string(),
  allDay: z.boolean(),
  location: z.string(),
  /** `saved`: the series is saved as a repeating event; `first-only`: its rule
   * cannot be kept and only the first date is saved. */
  repeats: z.enum(["none", "saved", "first-only"]),
  /** The message changes one date of a repeating event, not the whole event. */
  occurrenceOnly: z.boolean(),
  organizer: person.nullable(),
  guests: z.array(eventGuest).max(MAX_EVENT_GUESTS),
  guestCount: z.number().int().min(0),
  /** The mailbox address of this workspace that was invited, when one was. */
  selfEmail: z.string().nullable(),
  /** The message's sender passed the sender check (`sender_dmarc` is `pass`). */
  senderVerified: z.boolean(),
  /** The sender is the organizer (or, for a reply, the answering guest). */
  senderMatches: z.boolean(),
  /** Verified, from the organizer, and the same organizer the calendar already
   * holds for this event: only such a message may change a saved event. */
  fromOrganizer: z.boolean(),
  /** Accept, Maybe and Decline are offered. */
  canAnswer: z.boolean(),
  /** A cancellation, a one-date change or a guest's answer can be applied. */
  canApply: z.boolean(),
  /** Answering also sends a reply: only to a verified organizer. */
  willReply: z.boolean(),
  /** The event this invitation already has in the calendar. */
  saved: z
    .object({
      eventId: z.string().nullable(),
      sequence: z.number().int().min(0),
      selfStatus: participation,
      cancelled: z.boolean(),
      role: z.enum(["organizer", "attendee"]),
    })
    .nullable(),
  /** This message is older than what the calendar holds. */
  stale: z.boolean(),
  /** For a reply: the guest's answer it carries. */
  reply: z.object({ email: z.string(), name: z.string(), status: participation }).nullable(),
  /** Other events at the same time. */
  conflicts: z
    .array(z.object({ id: z.string(), title: z.string(), start: z.string(), end: z.string() }))
    .max(5),
});
export type InvitationView = z.infer<typeof invitationView>;

export const getInvitation = defineEndpoint({
  method: "GET",
  path: "/api/mail/:id/invitation",
  params,
  query: z.object({ timezone: zone.optional() }),
  response: z.object({ invitation: invitationView.nullable() }),
});

/** A calendar message for the person to send from their own mailbox. */
export const calendarMessage = z.object({
  mailboxId: z.string(),
  to: z.string(),
  subject: z.string(),
  text: z.string(),
  /** The iCalendar file to attach as `invite.ics`. */
  ics: z.string(),
  /** The message this answers, for threading; null for a new conversation. */
  replyToId: z.string().nullable(),
  /** Request identities for the draft, the file and the send. The same message
   * always carries the same ones, so a retry reuses the draft and never sends twice. */
  ids: z.object({ requestId: z.uuid(), uploadId: z.uuid(), intentId: z.uuid() }),
});
export type CalendarMessage = z.infer<typeof calendarMessage>;

const reviewed = z.object({
  /** What the person was shown; a different version on the server is refused. */
  uid: z.string().min(1).max(1000),
  sequence: z.number().int().min(0),
  timezone: zone,
});

/** Accept, maybe or decline. Saves the answer (and the event, unless declined)
 * and returns the reply for the person's mailbox to send. Sends nothing itself.
 * The same answer again has no reply once its earlier reply left Drafts, also
 * for a newer version that still lists that answer for the invited address. */
export const respondToInvitation = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/invitation/respond",
  params,
  body: reviewed.extend({ response: invitationResponse }),
  response: z.object({
    event: eventSchema.nullable(),
    /** False when the organizer already has this answer: no reply is due.
     * True again while an earlier reply for this answer has not left Drafts. */
    changed: z.boolean(),
    reply: calendarMessage.nullable(),
  }),
});

/** Applies what the person reviewed: an organizer's cancellation to the saved
 * event, or a guest's answer to the organizer's event. */
export const applyInvitation = defineEndpoint({
  method: "POST",
  path: "/api/mail/:id/invitation/apply",
  params,
  body: reviewed,
  response: z.object({ event: eventSchema.nullable() }),
});

/** Prepares the invitation, update or cancellation for an event's guests. It
 * records nothing as sent; the person's mailbox sends it and confirms. */
export const prepareEventInvitations = defineEndpoint({
  method: "POST",
  path: "/api/events/:id/invitations",
  params,
  body: z.object({
    kind: z.enum(["request", "cancel"]),
    mailboxId: z.string().min(1).max(64),
    revision: z.number().int().min(0),
    /** A cancellation for one guest who was removed, instead of every guest. */
    guest: z.email().max(254).optional(),
  }),
  response: z.object({
    event: eventSchema,
    message: calendarMessage,
    /** The version this message carries; recorded once its send is accepted. */
    sequence: z.number().int().min(0),
  }),
});

/** Records that an invitation, update or cancellation left: only for a send
 * the provider accepted. Until then the event does not count as invited. */
export const confirmEventInvitations = defineEndpoint({
  method: "POST",
  path: "/api/events/:id/invitations/confirm",
  params,
  body: z.object({
    kind: z.enum(["request", "cancel"]),
    sequence: z.number().int().min(0),
    intentId: z.uuid(),
  }),
  response: z.object({ event: eventSchema }),
});

/** Replaces an event's guests. Saving sends nothing. Answers already given by
 * guests who stay are kept. */
export const putEventGuests = defineEndpoint({
  method: "PUT",
  path: "/api/events/:id/guests",
  params,
  body: z.object({
    guests: z.array(eventGuestInput).max(MAX_EVENT_GUESTS),
    revision: z.number().int().min(0),
  }),
  response: z.object({ event: eventSchema }),
});
