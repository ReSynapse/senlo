/** The Repeat choices of the event editor and the RRULE they stand for. A rule
 * the editor cannot express is kept as written (`other`). */

import {
  type IcsWeekday,
  WEEKDAYS,
  civilToInstant,
  formatCivil,
  instantToCivil,
  parseCivil,
  parseRecurrenceRule,
  serializeRecurrenceRule,
} from "../icalendar/index.ts";

export type RepeatKind = "none" | "daily" | "weekly" | "monthly" | "yearly" | "other";

export interface RepeatChoice {
  kind: RepeatKind;
  /** Every `every` days, weeks, months or years. */
  every: number;
  /** Weekdays of a weekly repeat; empty means the start's own weekday. */
  days: IcsWeekday[];
  ends: "never" | "on" | "after";
  /** Last day (`YYYY-MM-DD`) when `ends` is `on`. */
  until: string;
  /** Number of occurrences when `ends` is `after`. */
  count: number;
  /** The rule as stored when `kind` is `other`. */
  rule: string | null;
}

export const NO_REPEAT: RepeatChoice = {
  kind: "none",
  every: 1,
  days: [],
  ends: "never",
  until: "",
  count: 10,
  rule: null,
};

/** The editor's choices for a stored rule, read in the event's zone. */
export function repeatChoice(rule: string | null | undefined, timezone: string): RepeatChoice {
  if (!rule) return { ...NO_REPEAT };
  try {
    const parsed = parseRecurrenceRule(rule);
    const simple =
      !parsed.byMonthDay &&
      !parsed.byMonth &&
      !parsed.byYearDay &&
      !parsed.bySetPos &&
      !parsed.weekStart;
    const days = parsed.byDay ?? [];
    if (
      !simple ||
      days.some((day) => day.nth !== undefined) ||
      (days.length && parsed.freq !== "weekly")
    )
      return { ...NO_REPEAT, kind: "other", rule };
    let until = "";
    if (parsed.until)
      until =
        parsed.until.kind === "date"
          ? parsed.until.date
          : parsed.until.kind === "utc"
            ? formatCivil(instantToCivil(Date.parse(`${parsed.until.local}Z`), timezone)).slice(
                0,
                10,
              )
            : parsed.until.local.slice(0, 10);
    return {
      kind: parsed.freq,
      every: parsed.interval,
      days: WEEKDAYS.filter((day) => days.some((item) => item.day === day)),
      ends: parsed.count !== undefined ? "after" : parsed.until ? "on" : "never",
      until,
      count: parsed.count ?? 10,
      rule,
    };
  } catch {
    return { ...NO_REPEAT, kind: "other", rule };
  }
}

/** The rule for the editor's choices, or null for an event that does not
 * repeat. Throws when a choice is out of range. */
export function repeatRule(choice: RepeatChoice, timezone: string): string | null {
  if (choice.kind === "none") return null;
  if (choice.kind === "other") return choice.rule;
  if (!Number.isInteger(choice.every) || choice.every < 1 || choice.every > 999)
    throw new Error("Repeat every 1 to 999.");
  const parts = [`FREQ=${choice.kind.toUpperCase()}`];
  if (choice.every > 1) parts.push(`INTERVAL=${choice.every}`);
  if (choice.ends === "after") {
    if (!Number.isInteger(choice.count) || choice.count < 1 || choice.count > 730)
      throw new Error("End after 1 to 730 times.");
    parts.push(`COUNT=${choice.count}`);
  } else if (choice.ends === "on") {
    // The whole last day counts, in the event's zone.
    const end = civilToInstant(parseCivil(`${choice.until}T23:59:59`), timezone);
    parts.push(
      `UNTIL=${new Date(end).toISOString().slice(0, 19).replaceAll("-", "").replaceAll(":", "")}Z`,
    );
  }
  if (choice.kind === "weekly" && choice.days.length)
    parts.push(`BYDAY=${WEEKDAYS.filter((day) => choice.days.includes(day)).join(",")}`);
  return serializeRecurrenceRule(parseRecurrenceRule(parts.join(";")));
}

const DAY_NAMES: Record<IcsWeekday, string> = {
  MO: "Mon",
  TU: "Tue",
  WE: "Wed",
  TH: "Thu",
  FR: "Fri",
  SA: "Sat",
  SU: "Sun",
};
export const repeatDayName = (day: IcsWeekday) => DAY_NAMES[day];

/** A short description such as "Every 2 weeks on Mon, Wed" for lists and the reader. */
export function describeRepeat(rule: string | null | undefined, timezone: string) {
  if (!rule) return "";
  const choice = repeatChoice(rule, timezone);
  if (choice.kind === "none") return "";
  if (choice.kind === "other") return "Repeats";
  const unit = { daily: "day", weekly: "week", monthly: "month", yearly: "year" }[choice.kind];
  let text = choice.every === 1 ? `Every ${unit}` : `Every ${choice.every} ${unit}s`;
  if (choice.kind === "weekly" && choice.days.length)
    text += ` on ${choice.days.map(repeatDayName).join(", ")}`;
  if (choice.ends === "after") text += `, ${choice.count} times`;
  if (choice.ends === "on") text += `, until ${choice.until}`;
  return text;
}
