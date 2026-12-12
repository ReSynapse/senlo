import type { CalendarEvent, Mail } from "../../../../../src/core/contracts/mail.ts";
import { streamAuthor } from "../../../../../src/core/mail-stream.ts";

/** "Nov 11 · 09:30", the web reader's date and time on one line. */
export function sentLabel(instant: string) {
  const date = new Date(instant);
  const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(date);
  const time = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(
    date,
  );
  return `${day} · ${time}`;
}

/** Your own mail and drafts read "You"; others show their name. */
export const authorLabel = (message: Mail) =>
  streamAuthor(message) === "theirs" ? message.senderName || message.from : "You";

export function eventSummary(event: CalendarEvent) {
  const format = new Intl.DateTimeFormat(undefined, {
    timeZone: event.timezone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  return `${format.format(new Date(event.start))} – ${format.format(new Date(event.end))} · ${event.timezone}`;
}

export const fileSize = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${Math.ceil(bytes / 1024)} KiB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
