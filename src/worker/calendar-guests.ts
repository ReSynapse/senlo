import { MAX_EVENT_GUESTS } from "../core/contracts/calendar-guests.ts";
import type { EventGuest, EventMeeting } from "../core/contracts/calendar-guests.ts";

const STATUSES = ["needs-action", "accepted", "declined", "tentative"] as const;
const status = (value: unknown): EventGuest["status"] =>
  STATUSES.find((item) => item === value) ?? "needs-action";

/** Event selects: guests and meeting state as JSON, read in the same statement. */
export const guestsJson = (event = "calendar_event") =>
  `(SELECT json_group_array(json_object('email',email,'name',name,'role',role,'status',status)) FROM (SELECT email,name,role,status FROM calendar_event_attendee a WHERE a.event_id=${event}.id ORDER BY email LIMIT ${MAX_EVENT_GUESTS}))`;
export const meetingJson = (event = "calendar_event") =>
  `(SELECT json_object('role',role,'organizerEmail',organizer_email,'organizerName',organizer_name,'selfEmail',self_email,'selfStatus',self_status,'cancelled',cancelled,'sequence',sequence,'sentSequence',sent_sequence) FROM calendar_event_meeting m WHERE m.event_id=${event}.id LIMIT 1)`;
export function parseGuests(value: unknown): EventGuest[] {
  try {
    const parsed: unknown = typeof value === "string" ? JSON.parse(value) : [];
    return Array.isArray(parsed)
      ? (parsed as Record<string, unknown>[]).map((row) => ({
          email: String(row.email ?? ""),
          name: String(row.name ?? ""),
          role: row.role === "optional" ? ("optional" as const) : ("required" as const),
          status: status(row.status),
        }))
      : [];
  } catch {
    return [];
  }
}
export function parseMeeting(value: unknown): EventMeeting | null {
  if (typeof value !== "string") return null;
  try {
    const row = JSON.parse(value) as Record<string, unknown>;
    return {
      role: row.role === "organizer" ? "organizer" : "attendee",
      organizer: { email: String(row.organizerEmail ?? ""), name: String(row.organizerName ?? "") },
      selfEmail: String(row.selfEmail ?? ""),
      selfStatus: status(row.selfStatus),
      cancelled: Boolean(row.cancelled),
      sequence: Number(row.sequence ?? 0),
      sentSequence: typeof row.sentSequence === "number" ? row.sentSequence : null,
    };
  } catch {
    return null;
  }
}
