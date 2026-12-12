import { z } from "zod";

/** Guests of an event and its meeting state (ADR 0240, 0241). */
export const participation = z.enum(["needs-action", "accepted", "declined", "tentative"]);
export const MAX_EVENT_GUESTS = 50;

const person = z.object({ email: z.string(), name: z.string() });
export const eventGuest = person.extend({
  role: z.enum(["required", "optional"]),
  status: participation,
});
export type EventGuest = z.infer<typeof eventGuest>;
export const eventGuestInput = z.object({
  email: z
    .email()
    .max(254)
    .transform((value) => value.toLowerCase()),
  name: z
    .string()
    .trim()
    .max(120)
    .refine((value) => !/[\r\n]/.test(value))
    .default(""),
  role: z.enum(["required", "optional"]).default("required"),
});

/** The meeting side of an event: who organizes it and where its invitations stand. */
export const eventMeeting = z.object({
  role: z.enum(["organizer", "attendee"]),
  organizer: person,
  /** This workspace's own address in the meeting. */
  selfEmail: z.string(),
  /** Attendee only: this workspace's answer. */
  selfStatus: participation,
  cancelled: z.boolean(),
  sequence: z.number().int().min(0),
  /** Organizer only: the version invitations were last sent at; null when never sent. */
  sentSequence: z.number().int().min(0).nullable(),
});
export type EventMeeting = z.infer<typeof eventMeeting>;
