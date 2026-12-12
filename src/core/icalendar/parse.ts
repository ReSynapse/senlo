/** Reads iCalendar text (RFC 5545) into typed events.
 *
 * Input is untrusted: size, line, component and list counts are bounded, a
 * broken event is skipped and counted rather than failing the file, and
 * nothing here throws anything but `IcsError`. */

import { IcsError } from "./errors.ts";
import type {
  IcsAlarm,
  IcsAttendee,
  IcsCalendar,
  IcsEvent,
  IcsEventNote,
  IcsOrganizer,
  IcsSkipReason,
} from "./model.ts";
import { expandOccurrences, parseRecurrenceRule } from "./recurrence.ts";
import {
  type IcsTime,
  civilToEpoch,
  daysFromCivil,
  civilFromDays,
  epochToCivil,
  formatCivil,
  formatCivilDate,
  icsTimeToInstant,
  parseBasicTime,
  parseCivil,
  resolveZoneName,
} from "./time.ts";

export interface IcsParseOptions {
  /** Most characters accepted; default 8 MiB. */
  maxLength?: number;
  /** Most unfolded lines; default 400,000. */
  maxLines?: number;
  /** Most events returned; default 10,000. Later ones are counted as skipped. */
  maxEvents?: number;
  /** Zone for X-less floating values when converting unresolved zones; default UTC. */
  zone?: string;
}

const MAX_LINE = 64 * 1024;
const MAX_DEPTH = 6;
const MAX_PROPERTIES = 4000;
const MAX_ATTENDEES = 1000;
const MAX_DATES = 4000;
const MAX_ALARMS = 20;
const MAX_TEXT = 32 * 1024;

interface Property {
  name: string;
  params: Map<string, string>;
  value: string;
}
interface Component {
  name: string;
  properties: Property[];
  children: Component[];
}

/** Splits `NAME;PARAM=value;PARAM="quoted":value`. */
function parseLine(line: string): Property | null {
  let index = 0;
  while (index < line.length && line[index] !== ";" && line[index] !== ":") index++;
  if (index === 0 || index === line.length) return null;
  const rawName = line.slice(0, index).toUpperCase();
  // vCard-style group prefixes ("item1.") are not part of the name.
  const name = rawName.includes(".") ? rawName.slice(rawName.lastIndexOf(".") + 1) : rawName;
  if (!/^[A-Z0-9-]+$/.test(name)) return null;
  const params = new Map<string, string>();
  while (line[index] === ";") {
    index++;
    const equals = line.indexOf("=", index);
    if (equals < 0) return null;
    const paramName = line.slice(index, equals).toUpperCase();
    index = equals + 1;
    let value = "";
    for (;;) {
      if (line[index] === '"') {
        const close = line.indexOf('"', index + 1);
        if (close < 0) return null;
        value += line.slice(index + 1, close);
        index = close + 1;
      } else {
        const begin = index;
        while (index < line.length && !";:,".includes(line[index]!)) index++;
        value += line.slice(begin, index);
      }
      if (line[index] !== ",") break;
      value += ",";
      index++;
    }
    // RFC 6868 caret encoding.
    value = value.replace(/\^([n'^])/g, (_, code: string) =>
      code === "n" ? "\n" : code === "'" ? '"' : "^",
    );
    if (params.size < 32 && !params.has(paramName)) params.set(paramName, value);
    if (index >= line.length) return null;
  }
  if (line[index] !== ":") return null;
  return { name, params, value: line.slice(index + 1) };
}

function parseComponents(text: string, options: IcsParseOptions): Component[] {
  const maxLength = options.maxLength ?? 8 * 1024 * 1024;
  const maxLines = options.maxLines ?? 400_000;
  if (text.length > maxLength) throw new IcsError("too_large", "This calendar file is too large.");
  const roots: Component[] = [];
  const stack: Component[] = [];
  let lines = 0;
  let components = 0;
  let position = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let pending: string | null = null;
  const handle = (line: string) => {
    if (!line.trim()) return;
    if (++lines > maxLines)
      throw new IcsError("too_many_lines", "This calendar file has too many lines.");
    const property = parseLine(line);
    const current = stack.at(-1);
    if (!property) {
      // A broken line inside an event spoils that event only.
      if (current)
        current.properties.push({ name: "X-SENLO-MALFORMED", params: new Map(), value: "" });
      return;
    }
    if (property.name === "BEGIN") {
      if (stack.length >= MAX_DEPTH)
        throw new IcsError("malformed", "This calendar file is nested too deeply.");
      if (++components > 200_000)
        throw new IcsError("too_many_components", "This calendar file has too many entries.");
      const component = { name: property.value.trim().toUpperCase(), properties: [], children: [] };
      if (current) current.children.push(component);
      else roots.push(component);
      stack.push(component);
    } else if (property.name === "END") {
      if (!current || current.name !== property.value.trim().toUpperCase())
        throw new IcsError("malformed", "This calendar file is not well formed.");
      stack.pop();
    } else if (current && current.properties.length < MAX_PROPERTIES) {
      current.properties.push(property);
      // A line cut at the cap lost its tail; the event says so.
      if (line.length >= MAX_LINE)
        current.properties.push({
          name: "X-SENLO-TRUNCATED",
          params: new Map(),
          value: property.name,
        });
    }
  };
  while (position <= text.length) {
    let end = text.indexOf("\n", position);
    if (end < 0) end = text.length;
    let line = text.slice(position, end);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    position = end + 1;
    if (pending !== null && (line.startsWith(" ") || line.startsWith("\t"))) {
      // Folded continuation. Over-long lines keep their head; the rest is dropped.
      if (pending.length < MAX_LINE) pending += line.slice(1, 1 + MAX_LINE - pending.length);
      continue;
    }
    if (pending !== null) handle(pending);
    pending = line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line;
  }
  if (pending !== null) handle(pending);
  if (stack.length) throw new IcsError("malformed", "This calendar file ends early.");
  return roots;
}

function unescapeText(value: string) {
  // `\\`, `\;`, `\,` are the character itself; `\n` and `\N` are a line break.
  const text = value.replace(/\\(.)/g, (whole, code: string) =>
    code === "n" || code === "N"
      ? "\n"
      : code === "\\" || code === ";" || code === ","
        ? code
        : whole,
  );
  return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
}

function first(component: Component, name: string) {
  return component.properties.find((property) => property.name === name);
}
function all(component: Component, name: string) {
  return component.properties.filter((property) => property.name === name);
}

/** Seconds in an RFC 5545 duration such as `-PT15M` or `P1DT2H`. */
export function parseIcsDuration(value: string) {
  const match =
    /^([+-])?P(?:(\d{1,6})W)?(?:(\d{1,6})D)?(?:T(?:(\d{1,6})H)?(?:(\d{1,6})M)?(?:(\d{1,7})S)?)?$/.exec(
      value.trim().toUpperCase(),
    );
  if (!match || match.slice(2).every((part) => part === undefined))
    throw new IcsError("invalid_time", "Unreadable duration.");
  const [, sign, weeks, days, hours, minutes, seconds] = match;
  const total =
    Number(weeks ?? 0) * 604_800 +
    Number(days ?? 0) * 86_400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0);
  return sign === "-" ? -total : total;
}

interface Observance {
  start: string;
  from: number;
  to: number;
  rule?: string;
  rdates: string[];
}
interface ZoneDefinition {
  zone: string | null;
  observances: Observance[];
}

function parseOffset(value: string) {
  const match = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(value.trim());
  if (!match) return null;
  const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? 0);
  return match[1] === "-" ? -seconds : seconds;
}

function zoneDefinitions(calendar: Component) {
  const zones = new Map<string, ZoneDefinition>();
  for (const component of calendar.children) {
    if (component.name !== "VTIMEZONE" || zones.size >= 200) continue;
    const tzid = first(component, "TZID")?.value.trim();
    if (!tzid) continue;
    const hint =
      first(component, "X-LIC-LOCATION")?.value ?? first(component, "TZID-ALIAS-OF")?.value;
    const observances: Observance[] = [];
    for (const child of component.children.slice(0, 400)) {
      if (child.name !== "STANDARD" && child.name !== "DAYLIGHT") continue;
      const from = parseOffset(first(child, "TZOFFSETFROM")?.value ?? "");
      const to = parseOffset(first(child, "TZOFFSETTO")?.value ?? "");
      const start = first(child, "DTSTART")?.value;
      if (from === null || to === null || !start) continue;
      try {
        const parsed = parseBasicTime(start);
        if (parsed.kind === "date") continue;
        observances.push({
          start: parsed.local,
          from,
          to,
          rule: first(child, "RRULE")?.value,
          rdates: all(child, "RDATE")
            .flatMap((property) => property.value.split(","))
            .slice(0, 400),
        });
      } catch {
        // An unreadable observance is ignored; the others still apply.
      }
    }
    zones.set(tzid, {
      zone: resolveZoneName(tzid) ?? (hint ? resolveZoneName(hint) : null),
      observances,
    });
  }
  return zones;
}

/** The UTC offset (seconds) a VTIMEZONE gives a wall clock, or null. */
function observedOffset(definition: ZoneDefinition, local: string) {
  if (!definition.observances.length) return null;
  const wall = civilToEpoch(parseCivil(local));
  let best: { onset: number; to: number } | null = null;
  for (const observance of definition.observances) {
    let onset: number | null = null;
    try {
      const start: IcsTime = { kind: "utc", local: observance.start };
      if (observance.rule) {
        const { occurrences } = expandOccurrences(
          { start, rule: parseRecurrenceRule(observance.rule) },
          { after: wall - 800 * 86_400_000, before: wall + 1, limit: 10 },
        );
        onset = occurrences.at(-1)?.instant ?? null;
        const base = civilToEpoch(parseCivil(observance.start));
        if (onset === null && base <= wall) onset = base;
      } else {
        const moments = [civilToEpoch(parseCivil(observance.start))];
        for (const value of observance.rdates) {
          const parsed = parseBasicTime(value.split("/")[0]!);
          if (parsed.kind !== "date") moments.push(civilToEpoch(parseCivil(parsed.local)));
        }
        const past = moments.filter((moment) => moment <= wall);
        onset = past.length ? Math.max(...past) : null;
      }
    } catch {
      onset = null;
    }
    if (onset !== null && (!best || onset > best.onset)) best = { onset, to: observance.to };
  }
  if (best) return best.to;
  // Before every listed change: the earliest observance's previous offset.
  const earliest = [...definition.observances].sort((a, b) => (a.start < b.start ? -1 : 1))[0]!;
  return earliest.from;
}

interface TimeContext {
  zones: Map<string, ZoneDefinition>;
  notes: Set<IcsEventNote>;
}

function parseTime(value: string, params: Map<string, string>, context: TimeContext): IcsTime {
  const parsed = parseBasicTime(value);
  if (parsed.kind === "date") return parsed;
  if (parsed.kind === "utc") return { kind: "utc", local: parsed.local };
  const tzid = params.get("TZID");
  if (!tzid) return { kind: "floating", local: parsed.local };
  const definition = context.zones.get(tzid);
  const zone = definition?.zone ?? resolveZoneName(tzid);
  if (zone === "UTC") return { kind: "utc", local: parsed.local };
  if (zone) return { kind: "zoned", local: parsed.local, zone };
  // An unknown zone: use the file's own definition to find the instant.
  context.notes.add("zone_unresolved");
  const offset = definition ? observedOffset(definition, parsed.local) : null;
  if (offset === null) return { kind: "floating", local: parsed.local };
  const instant = civilToEpoch(parseCivil(parsed.local)) - offset * 1000;
  return { kind: "utc", local: formatCivil(epochToCivil(instant)) };
}

function timeList(properties: Property[], context: TimeContext) {
  const times: IcsTime[] = [];
  for (const property of properties)
    for (const value of property.value.split(",")) {
      if (times.length >= MAX_DATES) {
        context.notes.add("dates_truncated");
        return times;
      }
      try {
        // RDATE may carry periods; their start is the occurrence.
        times.push(parseTime(value.split("/")[0]!, property.params, context));
      } catch {
        // One unreadable date does not spoil the event.
      }
    }
  return times;
}

function mailto(value: string) {
  const match = /^mailto:(.+)$/i.exec(value.trim());
  const address = match?.[1]?.trim().toLowerCase();
  return address && address.length <= 320 && /^[^\s@<>"]+@[^\s@<>"]+$/.test(address)
    ? address
    : null;
}

function clean(value: string | undefined, max = 500) {
  if (value === undefined) return undefined;
  let text = "";
  // Control characters become spaces, so a value never carries a line break.
  for (const char of value.slice(0, max * 4)) text += char < " " || char === "\u007f" ? " " : char;
  text = text.trim();
  return text ? text.slice(0, max) : undefined;
}

function utcStamp(property: Property | undefined) {
  if (!property) return undefined;
  try {
    const parsed = parseBasicTime(property.value);
    if (parsed.kind === "date") return undefined;
    return new Date(civilToEpoch(parseCivil(parsed.local))).toISOString();
  } catch {
    return undefined;
  }
}

function addSeconds(time: IcsTime, seconds: number): IcsTime {
  if (time.kind === "date") {
    const civil = parseCivil(time.date);
    const days =
      daysFromCivil(civil.year, civil.month, civil.day) + Math.max(1, Math.ceil(seconds / 86_400));
    return { kind: "date", date: formatCivilDate(civilFromDays(days)) };
  }
  // Durations in weeks or days are nominal; shorter ones are exact. Adding to
  // the wall clock keeps a "1 day" meeting at the same local time.
  const local = formatCivil(epochToCivil(civilToEpoch(parseCivil(time.local)) + seconds * 1000));
  return { ...time, local };
}

const ROLES: Record<string, IcsAttendee["role"]> = {
  CHAIR: "chair",
  "REQ-PARTICIPANT": "required",
  "OPT-PARTICIPANT": "optional",
  "NON-PARTICIPANT": "non-participant",
};
const PARTICIPATION: Record<string, IcsAttendee["status"]> = {
  "NEEDS-ACTION": "needs-action",
  ACCEPTED: "accepted",
  DECLINED: "declined",
  TENTATIVE: "tentative",
  DELEGATED: "delegated",
};

function parseEvent(
  component: Component,
  zones: Map<string, ZoneDefinition>,
  fallbackZone: string,
): IcsEvent | IcsSkipReason {
  if (first(component, "X-SENLO-MALFORMED")) return "malformed";
  const notes = new Set<IcsEventNote>();
  for (const cut of all(component, "X-SENLO-TRUNCATED"))
    notes.add(
      cut.value === "EXDATE" || cut.value === "RDATE" ? "dates_truncated" : "text_truncated",
    );
  const context = { zones, notes };
  const startProperty = first(component, "DTSTART");
  if (!startProperty) return "missing_start";
  let start: IcsTime;
  let end: IcsTime;
  try {
    start = parseTime(startProperty.value, startProperty.params, context);
    const endProperty = first(component, "DTEND");
    const duration = first(component, "DURATION");
    if (endProperty) {
      end = parseTime(endProperty.value, endProperty.params, context);
      if ((end.kind === "date") !== (start.kind === "date")) return "invalid_time";
    } else if (duration) end = addSeconds(start, Math.max(0, parseIcsDuration(duration.value)));
    else end = start.kind === "date" ? addSeconds(start, 86_400) : start;
    // An end before the start is a broken event; an equal end is a moment.
    if (icsTimeToInstant(end, fallbackZone) < icsTimeToInstant(start, fallbackZone))
      return "invalid_time";
    if (start.kind === "date" && end.kind === "date" && end.date <= start.date)
      end = addSeconds(start, 86_400);
  } catch {
    return "invalid_time";
  }
  const uid = clean(first(component, "UID")?.value, 1000) ?? "";
  if (!uid) notes.add("missing_uid");
  const event: IcsEvent = {
    uid,
    sequence: 0,
    summary: unescapeText(first(component, "SUMMARY")?.value ?? ""),
    description: unescapeText(first(component, "DESCRIPTION")?.value ?? ""),
    location: unescapeText(first(component, "LOCATION")?.value ?? ""),
    start,
    end,
    allDay: start.kind === "date",
    rdates: timeList(all(component, "RDATE"), context),
    exdates: timeList(all(component, "EXDATE"), context),
    attendees: [],
    alarms: [],
    notes: [],
  };
  const sequence = first(component, "SEQUENCE")?.value.trim();
  if (sequence && /^\d{1,9}$/.test(sequence)) event.sequence = Number(sequence);
  const url = clean(first(component, "URL")?.value, 2000);
  if (url && /^https?:\/\//i.test(url)) event.url = url;
  const status = first(component, "STATUS")?.value.trim().toUpperCase();
  if (status === "CONFIRMED" || status === "TENTATIVE" || status === "CANCELLED")
    event.status = status.toLowerCase() as IcsEvent["status"];
  const transparency = first(component, "TRANSP")?.value.trim().toUpperCase();
  if (transparency === "OPAQUE" || transparency === "TRANSPARENT")
    event.transparency = transparency.toLowerCase() as IcsEvent["transparency"];
  const rule = first(component, "RRULE");
  if (rule) {
    try {
      event.rule = parseRecurrenceRule(rule.value);
    } catch (error) {
      notes.add(
        error instanceof IcsError && error.code === "unsupported_rule"
          ? "recurrence_unsupported"
          : "recurrence_invalid",
      );
    }
  }
  const recurrenceId = first(component, "RECURRENCE-ID");
  if (recurrenceId) {
    try {
      event.recurrenceId = parseTime(recurrenceId.value, recurrenceId.params, context);
      if (recurrenceId.params.get("RANGE")?.toUpperCase() === "THISANDFUTURE")
        event.thisAndFuture = true;
    } catch {
      return "invalid_time";
    }
  }
  const organizer = first(component, "ORGANIZER");
  const organizerEmail = organizer ? mailto(organizer.value) : null;
  if (organizer && organizerEmail) {
    const value: IcsOrganizer = { email: organizerEmail };
    const name = clean(organizer.params.get("CN"));
    if (name) value.name = name;
    const sentBy = mailto(organizer.params.get("SENT-BY") ?? "");
    if (sentBy) value.sentBy = sentBy;
    event.organizer = value;
  }
  const seen = new Set<string>();
  for (const property of all(component, "ATTENDEE")) {
    const email = mailto(property.value);
    if (!email || seen.has(email)) continue;
    if (event.attendees.length >= MAX_ATTENDEES) {
      notes.add("attendees_truncated");
      break;
    }
    seen.add(email);
    const attendee: IcsAttendee = { email };
    const name = clean(property.params.get("CN"));
    if (name) attendee.name = name;
    const role = ROLES[property.params.get("ROLE")?.toUpperCase() ?? ""];
    if (role) attendee.role = role;
    const participation = PARTICIPATION[property.params.get("PARTSTAT")?.toUpperCase() ?? ""];
    if (participation) attendee.status = participation;
    const rsvp = property.params.get("RSVP")?.toUpperCase();
    if (rsvp === "TRUE" || rsvp === "FALSE") attendee.rsvp = rsvp === "TRUE";
    const type = property.params.get("CUTYPE")?.toLowerCase();
    if (type && ["individual", "group", "resource", "room", "unknown"].includes(type))
      attendee.type = type;
    event.attendees.push(attendee);
  }
  for (const child of component.children) {
    if (child.name !== "VALARM" || event.alarms.length >= MAX_ALARMS) continue;
    const trigger = first(child, "TRIGGER");
    if (!trigger) continue;
    try {
      const action = first(child, "ACTION")?.value.trim().toUpperCase();
      const alarm: IcsAlarm = {
        action:
          action === "DISPLAY"
            ? "display"
            : action === "EMAIL"
              ? "email"
              : action === "AUDIO"
                ? "audio"
                : "other",
        trigger:
          trigger.params.get("VALUE")?.toUpperCase() === "DATE-TIME"
            ? { kind: "absolute", instant: utcStamp(trigger) ?? "" }
            : {
                kind: "relative",
                seconds: parseIcsDuration(trigger.value),
                related: trigger.params.get("RELATED")?.toUpperCase() === "END" ? "end" : "start",
              },
      };
      if (alarm.trigger.kind === "absolute" && !alarm.trigger.instant) continue;
      const description = first(child, "DESCRIPTION");
      if (description) alarm.description = unescapeText(description.value).slice(0, 1000);
      event.alarms.push(alarm);
    } catch {
      // An unreadable alarm is dropped; the event stays.
    }
  }
  const created = utcStamp(first(component, "CREATED"));
  if (created) event.created = created;
  const modified = utcStamp(first(component, "LAST-MODIFIED"));
  if (modified) event.lastModified = modified;
  const stamp = utcStamp(first(component, "DTSTAMP"));
  if (stamp) event.stamp = stamp;
  event.notes = [...notes];
  return event;
}

/** Parses one or more VCALENDAR objects. Throws `IcsError` when the text is
 * not a calendar or exceeds a bound; broken events are counted in `skipped`. */
export function parseCalendar(text: string, options: IcsParseOptions = {}): IcsCalendar {
  const calendars = parseComponents(text, options).filter((root) => root.name === "VCALENDAR");
  if (!calendars.length) throw new IcsError("not_calendar", "This is not a calendar file.");
  const maxEvents = options.maxEvents ?? 10_000;
  const fallbackZone = options.zone ?? "UTC";
  const result: IcsCalendar = { events: [], skipped: [] };
  const skipped = new Map<IcsSkipReason, number>();
  for (const calendar of calendars) {
    const method = clean(first(calendar, "METHOD")?.value, 40)?.toUpperCase();
    if (method && /^[A-Z-]+$/.test(method)) result.method ??= method;
    result.productId ??= clean(first(calendar, "PRODID")?.value, 200);
    const name = first(calendar, "X-WR-CALNAME");
    if (name) result.name ??= clean(unescapeText(name.value), 200);
    const zone = first(calendar, "X-WR-TIMEZONE");
    if (zone) result.zone ??= resolveZoneName(zone.value) ?? undefined;
    const zones = zoneDefinitions(calendar);
    for (const component of calendar.children) {
      if (component.name !== "VEVENT") continue;
      if (result.events.length >= maxEvents) {
        skipped.set("too_many_events", (skipped.get("too_many_events") ?? 0) + 1);
        continue;
      }
      let event: IcsEvent | IcsSkipReason;
      try {
        event = parseEvent(component, zones, fallbackZone);
      } catch {
        event = "malformed";
      }
      if (typeof event === "string") skipped.set(event, (skipped.get(event) ?? 0) + 1);
      else result.events.push(event);
    }
  }
  result.skipped = [...skipped].map(([reason, count]) => ({ reason, count }));
  return result;
}
