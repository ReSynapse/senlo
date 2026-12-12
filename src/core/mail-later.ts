/** Scheduled send and undo send on the client (ADR 0218). */
import type { Mail } from "./contracts/mail.ts";

/** Undo send windows in seconds, like Gmail (5–30, 5 by default) and Apple Mail/Proton (10). 0 is off. */
export const UNDO_SEND_WINDOWS = [0, 5, 10, 20, 30] as const;
export type UndoSendWindow = (typeof UNDO_SEND_WINDOWS)[number];
export const DEFAULT_UNDO_SEND_WINDOW: UndoSendWindow = 5;

export function undoSendWindow(value: unknown): UndoSendWindow {
  const seconds = typeof value === "string" ? Number(value) : value;
  return (UNDO_SEND_WINDOWS as readonly unknown[]).includes(seconds)
    ? (seconds as UndoSendWindow)
    : DEFAULT_UNDO_SEND_WINDOW;
}

export const isHeld = (m: Pick<Mail, "folder" | "deliveryState">) =>
  m.folder === "drafts" && m.deliveryState === "scheduled";
/** The time lists order a message at: arrival, or the wake time of a snooze
 * that ended before snooze was retired (ADR 0250). */
export const listedTime = (m: Pick<Mail, "receivedAt" | "listedAt">) => m.listedAt ?? m.receivedAt;

export type LaterChoice = { label: string; at: number };

function at(base: Date, days: number, hour: number) {
  const day = new Date(base);
  day.setDate(day.getDate() + days);
  day.setHours(hour, 0, 0, 0);
  return day.getTime();
}
const daysUntil = (now: Date, weekday: number) => (weekday - now.getDay() + 7) % 7 || 7;

/** Scheduled send choices in local time. */
export function scheduleChoices(now = new Date()): LaterChoice[] {
  const choices: LaterChoice[] = [
    { label: "Tomorrow morning", at: at(now, 1, 8) },
    { label: "Tomorrow afternoon", at: at(now, 1, 13) },
  ];
  if (now.getDay() !== 0)
    choices.push({ label: "Monday morning", at: at(now, daysUntil(now, 1), 8) });
  return unique(choices);
}

function unique(choices: LaterChoice[]) {
  const seen = new Set<number>();
  return choices.filter((choice) => !seen.has(choice.at) && seen.add(choice.at));
}

/** "today 15:00", "tomorrow 8:00", "Mon 8:00", "12 Nov 8:00". */
export function laterLabel(time: number, now = new Date()) {
  const date = new Date(time);
  const clock = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const days = Math.round((at(date, 0, 0) - at(now, 0, 0)) / 86_400_000);
  if (days === 0) return `today ${clock}`;
  if (days === 1) return `tomorrow ${clock}`;
  if (days > 1 && days < 7)
    return `${date.toLocaleDateString(undefined, { weekday: "short" })} ${clock}`;
  return `${date.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  })} ${clock}`;
}

/** Short weekday and time for a menu row whose label already names the day: "Sun 8:00 AM". */
export function choiceTime(time: number) {
  return new Date(time).toLocaleString(undefined, {
    weekday: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Value for an `<input type="datetime-local">` in local time. */
export function localInputValue(time: number) {
  const d = new Date(time);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
