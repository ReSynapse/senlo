import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
import { eventReminders } from "./mail.ts";

/** One person's reminder choices in one workspace (ADR 0239). */
export const reminderSettings = z.object({
  /** Show a notice in the open app when a reminder is due. */
  inApp: z.boolean(),
  /** Email the reminder to this person's account address. */
  email: z.boolean(),
  /** Reminders the editor offers first for a new event. */
  defaultReminders: z.array(z.number().int().min(0)),
});
export const reminderSettingsInput = z.object({
  inApp: z.boolean(),
  email: z.boolean(),
  defaultReminders: eventReminders,
});
export type ReminderSettings = z.infer<typeof reminderSettings>;

export const getReminderSettings = defineEndpoint({
  method: "GET",
  path: "/api/calendar/reminder-settings",
  response: z.object({ settings: reminderSettings }),
});
export const putReminderSettings = defineEndpoint({
  method: "PUT",
  path: "/api/calendar/reminder-settings",
  body: reminderSettingsInput,
  response: z.object({ settings: reminderSettings }),
});

export const upcomingReminder = z.object({
  eventId: z.string(),
  title: z.string(),
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  timezone: z.string(),
  location: z.string(),
  offset: z.number().int().min(0),
  /** The instant the reminder is due. */
  dueAt: z.iso.datetime(),
});
export type UpcomingReminder = z.infer<typeof upcomingReminder>;
/** Reminders due in the next day, for the open app to show on time. Empty when
 * this person turned in-app reminders off. */
export const listUpcomingReminders = defineEndpoint({
  method: "GET",
  path: "/api/calendar/reminders",
  response: z.object({ reminders: z.array(upcomingReminder) }),
});
