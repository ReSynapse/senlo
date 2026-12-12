import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import {
  eventCreationInput,
  eventCreationResult,
  type EventCreationResult,
} from "../core/contracts/event-creations.ts";
import type { AppEnv } from "./env.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import { parseReminders, pendingFireAt, remindersJson } from "./calendar-reminders.ts";
import { seriesEnd } from "../core/icalendar/index.ts";
import { assertRoomForSeries } from "./calendar-service.ts";
import { assertCalendar } from "./calendars.ts";
import { DEFAULT_CALENDAR_ID } from "../core/contracts/calendars.ts";

type Ctx = Context<AppEnv>;
const missing = () => new HTTPException(404, { message: "Event creation not found." });
const denied = () =>
  new HTTPException(403, { message: "Calendar access changed. Refresh before continuing." });

/** Capture request authority; every SQL admission and final private read rechecks it. */
function authority(c: Ctx) {
  const session = c.var.session;
  if (!session) throw denied();
  const organizationId = c.var.membership.organizationId,
    userId = session.user.id,
    sessionId = session.session.id,
    security = c.var.securityWriteScope?.predicate();
  return {
    organizationId,
    userId,
    sql: `EXISTS(SELECT 1 FROM session s JOIN member m ON m.user_id=s.user_id AND m.organization_id=s.active_organization_id WHERE s.id=? AND s.user_id=? AND s.active_organization_id=? AND s.expires_at>${SECURITY_NOW_SQL}) AND (${security?.sql ?? "1"})`,
    params: [sessionId, userId, organizationId, ...(security?.params ?? [])],
  };
}
async function assertAuthority(c: Ctx, a: ReturnType<typeof authority>) {
  const current = await c.env.DB.prepare(`SELECT 1 AS admitted WHERE ${a.sql}`)
    .bind(...a.params)
    .first<{ admitted: number }>();
  if (!current) throw denied();
}
interface CreationRow {
  id: string;
  event_id: string | null;
  state: "created" | "cancelled";
  input: string;
  created_at: number;
  live_id: string | null;
  title: string;
  revision: number;
  starts_at: string;
  ends_at: string;
  timezone: string;
  location: string;
  attendees: string;
  source_mail_id: string | null;
  is_demo: number;
  reminders: string | null;
  recurrence_rule: string | null;
  calendar_id: string | null;
}
/** Removing an event replaces its creation's input with this keyed digest
 * (ADR 0202). The receipt then answers only a replay that sends the same input. */
export const ERASED_CREATION_INPUT = "erased-v1:";
/** Without the secret (offline callers) the digest is random: the receipt then
 * answers no replay, which still never creates the event again. */
export async function erasedCreationInput(secret: string | undefined, id: string, input: string) {
  if (!secret)
    return (
      ERASED_CREATION_INPUT +
      Array.from(crypto.getRandomValues(new Uint8Array(32)), (value) =>
        value.toString(16).padStart(2, "0"),
      ).join("")
    );
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`senlo-event-creation-v1\0${id}\0${input}`),
  );
  return (
    ERASED_CREATION_INPUT +
    Array.from(new Uint8Array(mac), (value) => value.toString(16).padStart(2, "0")).join("")
  );
}
const changedChoices = () =>
  new HTTPException(409, {
    message: "This event request already belongs to different choices. Check its saved result.",
  });
/** `intent` is the replayed request's canonical input, when there is one. */
async function lookup(c: Ctx, id: string, intent?: string): Promise<EventCreationResult | null> {
  const a = authority(c);
  const row = await c.env.DB.prepare(
    `SELECT r.id,r.event_id,r.state,r.input,r.created_at,e.id AS live_id,e.title,e.revision,e.starts_at,e.ends_at,e.timezone,e.location,e.attendees,e.source_mail_id,e.is_demo,e.recurrence_rule,e.calendar_id,${remindersJson("e")} AS reminders FROM calendar_event_creation r LEFT JOIN calendar_event e ON e.id=r.event_id AND e.organization_id=r.organization_id AND r.state='created' WHERE r.id=? AND r.organization_id=? AND r.user_id=? AND (${a.sql})`,
  )
    .bind(id, a.organizationId, a.userId, ...a.params)
    .first<CreationRow>();
  if (!row) {
    await assertAuthority(c, a);
    return null;
  }
  // D1 may finish a read before its promise is delivered. Recheck after the
  // private data has arrived, so held-read revocation cannot publish that data.
  await assertAuthority(c, a);
  let input = row.input;
  if (input.startsWith(ERASED_CREATION_INPUT)) {
    // The event was removed and its choices erased: only the same request matches.
    if (intent === undefined) return null;
    if (input !== (await erasedCreationInput(c.env.BETTER_AUTH_SECRET, row.id, intent)))
      throw changedChoices();
    input = intent;
  }
  return eventCreationResult.parse({
    creation: {
      id: row.id,
      eventId: row.event_id,
      state: row.state,
      input: JSON.parse(input),
      createdAt: row.created_at,
    },
    event: row.live_id
      ? {
          id: row.live_id,
          title: row.title,
          revision: row.revision,
          start: row.starts_at,
          end: row.ends_at,
          timezone: row.timezone,
          location: row.location,
          attendees: row.attendees,
          sourceMailId: row.source_mail_id,
          isDemo: Boolean(row.is_demo),
          reminders: parseReminders(row.reminders),
          recurrence: row.recurrence_rule,
          seriesId: row.recurrence_rule ? row.live_id : null,
          occurrence: null,
          calendarId: row.calendar_id ?? DEFAULT_CALENDAR_ID,
        }
      : null,
  });
}
export async function readEventCreation(c: Ctx, id: string) {
  const result = await lookup(c, id);
  if (!result) throw missing();
  return result;
}
export async function saveEventCreation(
  c: Ctx,
  id: string,
  raw: z.input<typeof eventCreationInput>,
) {
  return settleEventCreation(c, id, raw, "created");
}
export async function cancelEventCreation(
  c: Ctx,
  id: string,
  raw: z.input<typeof eventCreationInput>,
) {
  return settleEventCreation(c, id, raw, "cancelled");
}
async function settleEventCreation(
  c: Ctx,
  id: string,
  raw: z.input<typeof eventCreationInput>,
  state: "created" | "cancelled",
) {
  // Fixed schema order, instant normalization, trimming and defaults define the
  // immutable semantic request independently of JSON wire whitespace/key order.
  const input = eventCreationInput.parse(raw),
    intent = JSON.stringify(input);
  const recover = async () => {
    const result = await lookup(c, id, intent);
    if (result && JSON.stringify(result.creation.input) !== intent) throw changedChoices();
    return result;
  };
  const previous = await recover();
  if (previous) return previous;
  const a = authority(c),
    eventId = state === "created" ? crypto.randomUUID() : null,
    createdAt = Date.now(),
    recurrence = input.recurrence ?? null;
  if (state === "created" && recurrence) await assertRoomForSeries(c.var.db, a.organizationId);
  if (state === "created") await assertCalendar(c.var.db, a.organizationId, input.calendarId);
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO calendar_event_creation(id,organization_id,user_id,event_id,state,input,created_at) SELECT ?,?,?,?,?,?,? WHERE (${a.sql}) AND (?='cancelled' OR ? IS NULL OR EXISTS(SELECT 1 FROM mail WHERE id=? AND organization_id=?)) ON CONFLICT(id) DO NOTHING`,
    ).bind(
      id,
      a.organizationId,
      a.userId,
      eventId,
      state,
      intent,
      createdAt,
      ...a.params,
      state,
      input.sourceMailId,
      input.sourceMailId,
      a.organizationId,
    ),
    c.env.DB.prepare(
      `INSERT INTO calendar_event(id,organization_id,title,starts_at,ends_at,timezone,location,attendees,source_mail_id,recurrence_rule,series_until,calendar_id) SELECT r.event_id,r.organization_id,?,?,?,?,?,?,?,?,?,(SELECT k.id FROM calendar k WHERE k.id=? AND k.organization_id=r.organization_id AND k.is_default=0) FROM calendar_event_creation r WHERE r.id=? AND r.organization_id=? AND r.user_id=? AND r.event_id=? AND r.state='created' AND r.input=? AND (${a.sql}) AND (? IS NULL OR EXISTS(SELECT 1 FROM mail WHERE id=? AND organization_id=?))`,
    ).bind(
      input.title,
      input.start,
      input.end,
      input.timezone,
      input.location,
      input.attendees,
      input.sourceMailId,
      recurrence,
      recurrence ? seriesEnd({ ...input, rule: recurrence }) : null,
      // Null or `default` matches no row: the event joins the default calendar.
      input.calendarId ?? null,
      id,
      a.organizationId,
      a.userId,
      eventId,
      intent,
      ...a.params,
      input.sourceMailId,
      input.sourceMailId,
      a.organizationId,
    ),
    // Reminder rows exist only beside the event this request's own receipt created.
    ...(state === "created" ? (input.reminders ?? []) : []).map((offset) =>
      c.env.DB.prepare(
        "INSERT INTO calendar_event_reminder(id,organization_id,event_id,offset_minutes,fire_at) SELECT ?,r.organization_id,r.event_id,?,? FROM calendar_event_creation r JOIN calendar_event e ON e.id=r.event_id AND e.organization_id=r.organization_id WHERE r.id=? AND r.organization_id=? AND r.user_id=? AND r.event_id=? AND r.state='created' AND r.input=? ON CONFLICT(event_id,offset_minutes) DO NOTHING",
      ).bind(
        crypto.randomUUID(),
        offset,
        pendingFireAt(input, offset, createdAt),
        id,
        a.organizationId,
        a.userId,
        eventId,
        intent,
      ),
    ),
  ]);
  // Only this request's fresh server UUID can create its event. A winning
  // concurrent request is recovered here; exact replay never inserts again.
  const result = await recover();
  if (!result) throw missing();
  return result;
}
