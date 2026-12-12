import type { CalendarEvent } from "../../../core/contracts/mail.ts";

export const titleCase = (v: string) => v.charAt(0).toUpperCase() + v.slice(1);
export const initials = (v: string) =>
  v
    .split(/\s+/)
    .map((p) => p[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
export const dateLabel = (date: string) =>
  new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(date));
export const timeLabel = (date: string) =>
  new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(date));
/** List dates: today's mail shows its time, this year's its day, older mail its year too. */
export function rowDateLabel(date: string, now = new Date()) {
  const at = new Date(date);
  if (at.toDateString() === now.toDateString()) return timeLabel(date);
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(at);
}

export const timezones = ["UTC", ...Intl.supportedValuesOf("timeZone")];
/** "Thu, Nov 20, 11:00 – 11:30 AM · Brussels": one date for a same-day event. */
export function eventSummary(event: CalendarEvent, timezone: string) {
  const range = new Intl.DateTimeFormat(undefined, {
    timeZone: timezone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).formatRange(new Date(event.start), new Date(event.end));
  const where = event.location.trim().replace(/\s+/g, " ");
  return `${range} · ${zoneName(timezone)}${where ? `\n${where}` : ""}`;
}
/** "Europe/Brussels" reads as "Brussels"; UTC stays UTC. */
const zoneName = (timezone: string) => timezone.split("/").pop()!.replaceAll("_", " ");
/** "Nov 20, 11:00 – 11:30 AM": one date when the event stays on one day, no zone. */
export function eventRange(event: CalendarEvent, timezone: string) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: timezone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).formatRange(new Date(event.start), new Date(event.end));
}
export function timeLabelIn(instant: string, timezone: string) {
  return new Intl.DateTimeFormat(undefined, {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(instant));
}
