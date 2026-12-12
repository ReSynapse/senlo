/** The parts of an iCalendar object (RFC 5545) senlo reads and writes. */

import type { IcsRecurrenceRule } from "./recurrence.ts";
import type { IcsTime } from "./time.ts";

export type IcsAttendeeRole = "chair" | "required" | "optional" | "non-participant";
export type IcsParticipation = "needs-action" | "accepted" | "declined" | "tentative" | "delegated";

export interface IcsOrganizer {
  /** Lower-cased address from the `mailto:` value. */
  email: string;
  name?: string;
  sentBy?: string;
}

export interface IcsAttendee {
  email: string;
  name?: string;
  role?: IcsAttendeeRole;
  status?: IcsParticipation;
  /** The organizer asked this attendee to answer. */
  rsvp?: boolean;
  /** CUTYPE: `individual`, `group`, `resource`, `room` or `unknown`. */
  type?: string;
}

export type IcsAlarmTrigger =
  /** Seconds relative to the start or end; negative is before. */
  | { kind: "relative"; seconds: number; related: "start" | "end" }
  /** An ISO 8601 instant. */
  | { kind: "absolute"; instant: string };

export interface IcsAlarm {
  action: "display" | "email" | "audio" | "other";
  trigger: IcsAlarmTrigger;
  description?: string;
}

/** Things about an event the reader should know but that did not stop it. */
export type IcsEventNote =
  | "missing_uid"
  | "zone_unresolved"
  | "recurrence_unsupported"
  | "recurrence_invalid"
  | "attendees_truncated"
  | "dates_truncated"
  | "text_truncated";

export interface IcsEvent {
  uid: string;
  sequence: number;
  summary: string;
  description: string;
  location: string;
  url?: string;
  start: IcsTime;
  /** Exclusive end, of the same kind as `start`. An all-day event ends on the
   * date after its last day. */
  end: IcsTime;
  allDay: boolean;
  status?: "confirmed" | "tentative" | "cancelled";
  /** `transparent` events do not block time. */
  transparency?: "opaque" | "transparent";
  rule?: IcsRecurrenceRule;
  rdates: IcsTime[];
  exdates: IcsTime[];
  /** Set on an override: the occurrence of the series this event replaces. */
  recurrenceId?: IcsTime;
  /** The override also applies to every later occurrence (RANGE=THISANDFUTURE). */
  thisAndFuture?: boolean;
  organizer?: IcsOrganizer;
  attendees: IcsAttendee[];
  alarms: IcsAlarm[];
  /** ISO 8601 instants. */
  created?: string;
  lastModified?: string;
  stamp?: string;
  notes: IcsEventNote[];
}

/** What `serializeCalendar` needs for an event; everything else is optional. */
export type IcsEventInput = Pick<IcsEvent, "uid" | "start" | "end"> &
  Partial<Omit<IcsEvent, "uid" | "start" | "end" | "allDay" | "notes">>;

export type IcsSkipReason = "missing_start" | "invalid_time" | "malformed" | "too_many_events";

export interface IcsCalendar {
  /** Upper-case iTIP method (`REQUEST`, `REPLY`, `CANCEL`, `PUBLISH`, …). */
  method?: string;
  productId?: string;
  /** X-WR-CALNAME. */
  name?: string;
  /** X-WR-TIMEZONE, when it names a known zone. */
  zone?: string;
  events: IcsEvent[];
  /** Events left out, counted by reason. Nothing from the file is quoted. */
  skipped: { reason: IcsSkipReason; count: number }[];
}
