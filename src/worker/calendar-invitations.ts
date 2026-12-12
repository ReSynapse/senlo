import { HTTPException } from "hono/http-exception";
import { isAllDayEvent } from "../core/calendar-reminders.ts";
import type {
  CalendarMessage,
  EventGuest,
  InvitationResponse,
  InvitationView,
} from "../core/contracts/calendar-invitations.ts";
import { MAX_EVENT_GUESTS } from "../core/contracts/calendar-guests.ts";
import { eventRecurrence } from "../core/contracts/mail.ts";
import { PUBLIC_MAIL_LIMITS } from "../core/contracts/onboarding.ts";
import {
  IcsError,
  type IcsEvent,
  type IcsEventInput,
  type IcsParticipation,
  type IcsTime,
  formatIcsTime,
  icsTimeToInstant,
  instantToIcsTime,
  parseBasicTime,
  parseCalendar,
  parseRecurrenceRule,
  seriesEnd,
  seriesOccurrence,
  serializeCalendar,
  serializeRecurrenceRule,
  splitExceptions,
} from "../core/icalendar/index.ts";
import { attachmentBytes, attachmentRows } from "./attachments.ts";
import {
  assertRoomForSeries,
  editEvent,
  ownedEvent,
  removeEvent,
  splitEventId,
  toEvent,
} from "./calendar-service.ts";
import { pendingFireAt, reminderWhen } from "./calendar-reminders.ts";
import { createDb } from "./db/client.ts";
import type { AppBindings } from "./env.ts";
import { publicSendingLimited } from "./mail-send.ts";
import { ownedMail } from "./mail-service.ts";

/**
 * Invitations in mail (ADR 0240, 0241). A message's calendar part is read when
 * a person opens it, never applied on arrival: the person accepts, declines or
 * applies an update. Nothing here sends mail; it returns the iCalendar reply or
 * invitation for the person's own mailbox to send through the ordinary send path.
 *
 * Fences, all enforced here and not in the client:
 * - Once an invitation is saved, only a verified message from the organizer the
 *   calendar holds for it can change or cancel the saved event.
 * - A guest's answer is recorded only from that guest's own verified address,
 *   and never an older answer over a newer one.
 * - A reply is prepared only for a verified organizer.
 * - An invitation counts as sent only after its send was accepted.
 */

/** Calendar parts larger than this are not read. */
export const MAX_INVITATION_BYTES = 256 * 1024;
type Status = EventGuest["status"];
const iso = (ms: number) => new Date(ms).toISOString();
/** One line of bounded text without control characters, for subjects, bodies and columns. */
const clean = (value: string, limit: number) =>
  // oxlint-disable-next-line no-control-regex -- untrusted calendar text must lose control characters.
  [...value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim()].slice(0, limit).join("");
const status = (value: IcsParticipation | undefined): Status =>
  value === "accepted" || value === "declined" || value === "tentative" ? value : "needs-action";
function validZone(zone: string | undefined) {
  try {
    if (zone) new Intl.DateTimeFormat("en", { timeZone: zone });
    return zone || "UTC";
  } catch {
    return "UTC";
  }
}
const stale = () =>
  new HTTPException(409, { message: "This invitation changed. Review it again." });
const notOrganizer = () =>
  new HTTPException(409, {
    message: "This message is not from the event's organizer, so it cannot change your calendar.",
  });
const occurrenceKey = (time: IcsTime, zone: string) =>
  formatIcsTime(instantToIcsTime(icsTimeToInstant(time, zone), zone));

/** A stable UUID for one part of one calendar message, so a retry is the same request. */
async function stableId(...parts: (string | number)[]) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(parts.join("\u0000"))),
  ).slice(0, 16);
  digest[6] = (digest[6]! & 0x0f) | 0x40;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = Array.from(digest, (value) => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
async function messageIds(...parts: (string | number)[]) {
  const [requestId, uploadId, intentId] = await Promise.all(
    ["draft", "file", "send"].map((part) => stableId("senlo-calendar-message-v1", part, ...parts)),
  );
  return { requestId: requestId!, uploadId: uploadId!, intentId: intentId! };
}
/** The day a message is prepared: its DTSTAMP, so the same day's retry carries the same file. */
const stampOf = (now: number) => new Date(Math.floor(now / 86_400_000) * 86_400_000);

interface Loaded {
  mail: Awaited<ReturnType<typeof ownedMail>>;
  method: InvitationView["method"];
  event: IcsEvent;
  /** The file names one date of a series and not the series itself. */
  occurrenceOnly: boolean;
}

/** The event of the message's calendar part, when it has a readable one. */
async function load(env: AppBindings, organizationId: string, mailId: string) {
  const mail = await ownedMail(createDb(env.DB), organizationId, mailId);
  // Only mail that arrived from outside can invite; own drafts and sent copies cannot.
  if (mail.originFolder !== "inbox") return null;
  const part = (await attachmentRows(env, organizationId, mailId)).find(
    (row) =>
      row.size <= MAX_INVITATION_BYTES &&
      (/^(text\/calendar|application\/ics)\b/i.test(row.type) || /\.ics$/i.test(row.filename)),
  );
  if (!part) return null;
  let calendar;
  try {
    calendar = parseCalendar(new TextDecoder().decode(await attachmentBytes(env, part)), {
      maxLength: MAX_INVITATION_BYTES,
      maxEvents: 20,
    });
  } catch (error) {
    if (error instanceof IcsError) return null;
    throw error;
  }
  const master = calendar.events.find((item) => !item.recurrenceId),
    event = master ?? calendar.events[0];
  if (!event || !event.uid || event.uid.length > 1000) return null;
  const method =
    calendar.method === "REQUEST"
      ? "request"
      : calendar.method === "CANCEL"
        ? "cancel"
        : calendar.method === "REPLY"
          ? "reply"
          : "other";
  return { mail, method, event, occurrenceOnly: !master } satisfies Loaded;
}

interface MeetingRow {
  id: string;
  event_id: string | null;
  sequence: number;
  role: "organizer" | "attendee";
  self_status: Status;
  cancelled: number;
  organizer_email: string;
  reply_round: number;
}

/** The rule and removed dates of a repeating invitation, when senlo can keep them. */
function seriesFields(event: IcsEvent, timed: { start: string; end: string; timezone: string }) {
  if (!event.rule) return null;
  try {
    const rule = eventRecurrence.safeParse(serializeRecurrenceRule(event.rule));
    if (!rule.success) return null;
    return {
      rule: rule.data,
      until: seriesEnd({ ...timed, rule: rule.data }),
      exdates: event.exdates
        .slice(0, 1000)
        .map((time) => occurrenceKey(time, timed.timezone))
        .join(","),
    };
  } catch {
    return null;
  }
}

async function describe(
  env: AppBindings,
  organizationId: string,
  loaded: Loaded,
  viewerZone: string | undefined,
) {
  const { mail, event, method, occurrenceOnly } = loaded;
  const zone = event.start.kind === "zoned" ? validZone(event.start.zone) : validZone(viewerZone);
  const start = icsTimeToInstant(event.start, zone);
  let end = icsTimeToInstant(event.end, zone);
  if (!(end > start)) end = start + (event.allDay ? 24 : 1) * 3_600_000;
  const timed = { start: iso(start), end: iso(end), timezone: zone };
  const organizer = event.organizer
    ? { email: event.organizer.email.toLowerCase(), name: clean(event.organizer.name ?? "", 120) }
    : null;
  const guests = event.attendees.slice(0, MAX_EVENT_GUESTS).map((guest): EventGuest => ({
    email: guest.email.toLowerCase(),
    name: clean(guest.name ?? "", 120),
    role: guest.role === "optional" ? "optional" : "required",
    status: status(guest.status),
  }));
  const [boxes, meetings, overlaps] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare("SELECT id,address,name FROM mailbox WHERE organization_id=?").bind(
      organizationId,
    ),
    env.DB.prepare(
      "SELECT id,event_id,sequence,role,self_status,cancelled,organizer_email,reply_round FROM calendar_event_meeting WHERE organization_id=? AND uid=?",
    ).bind(organizationId, event.uid),
    env.DB.prepare(
      "SELECT id,title,starts_at,ends_at FROM calendar_event WHERE organization_id=? AND julianday(ends_at)>julianday(?) AND julianday(starts_at)<julianday(?) ORDER BY starts_at,id LIMIT 6",
    ).bind(organizationId, timed.start, timed.end),
  ]);
  const mailboxes = boxes!.results as { id: string; address: string; name: string }[];
  const saved = (meetings!.results[0] as MeetingRow | undefined) ?? null;
  const invited = new Set(guests.map((guest) => guest.email));
  // The mailbox that received the message first, then any other invited address.
  const self =
    mailboxes.find((box) => box.id === mail.mailboxId && invited.has(box.address.toLowerCase())) ??
    mailboxes.find((box) => invited.has(box.address.toLowerCase())) ??
    null;
  const sender = mail.from.trim().toLowerCase(),
    senderVerified = mail.senderDmarc === "pass",
    answering = method === "reply" ? (guests[0] ?? null) : null;
  const senderMatches =
    method === "reply"
      ? Boolean(answering && answering.email === sender)
      : Boolean(
          organizer &&
          (organizer.email === sender || event.organizer?.sentBy?.toLowerCase() === sender),
        );
  // The organizer the calendar already holds for this UID, when it holds one.
  const sameOrganizer =
    !saved || saved.role !== "attendee" || organizer?.email === saved.organizer_email;
  const fromOrganizer = method !== "reply" && senderVerified && senderMatches && sameOrganizer;
  const isStale = Boolean(saved && event.sequence < saved.sequence);

  // One date of a repeating event: only applicable to a saved series that has it.
  let occurrence: { eventId: string; key: string } | null = null;
  if (occurrenceOnly && event.recurrenceId && saved?.event_id && saved.role === "attendee") {
    const row = await ownedEvent(createDb(env.DB), organizationId, saved.event_id).catch(
      () => null,
    );
    if (row?.recurrenceRule) {
      const key = occurrenceKey(event.recurrenceId, row.timezone);
      const found = seriesOccurrence(
        {
          start: row.start,
          end: row.end,
          timezone: row.timezone,
          rule: row.recurrenceRule,
          exdates: row.recurrenceExdates,
        },
        key,
      );
      if (found) occurrence = { eventId: row.id, key };
    }
  }

  const series = occurrenceOnly ? null : seriesFields(event, timed);
  const repeating = Boolean(event.rule) || event.rdates.length > 0;
  let canAnswer = false,
    canApply = false;
  if (method === "request" && !occurrenceOnly)
    canAnswer =
      !isStale &&
      saved?.role !== "organizer" &&
      sameOrganizer &&
      // A new version of a saved event must come from its organizer; the same
      // version only changes this workspace's own answer.
      (!saved?.event_id || event.sequence === saved.sequence || fromOrganizer);
  else if (method === "request" || method === "cancel") {
    if (occurrenceOnly) canApply = Boolean(occurrence) && fromOrganizer && !isStale;
    else
      canApply =
        method === "cancel" &&
        Boolean(saved?.event_id) &&
        saved?.role === "attendee" &&
        !saved.cancelled &&
        !isStale &&
        fromOrganizer;
  } else if (method === "reply")
    canApply =
      Boolean(saved?.event_id) &&
      saved?.role === "organizer" &&
      Boolean(answering) &&
      senderVerified &&
      senderMatches &&
      !isStale;

  const view: InvitationView = {
    method,
    uid: event.uid,
    sequence: event.sequence,
    title: clean(event.summary, 200) || "(No title)",
    start: timed.start,
    end: timed.end,
    timezone: zone,
    allDay: event.allDay,
    location: clean(event.location, 500),
    repeats: !repeating || occurrenceOnly ? "none" : series ? "saved" : "first-only",
    occurrenceOnly,
    organizer,
    guests,
    guestCount: event.attendees.length,
    selfEmail: self?.address ?? null,
    senderVerified,
    senderMatches,
    fromOrganizer,
    canAnswer,
    canApply,
    willReply: canAnswer && Boolean(self) && Boolean(organizer) && senderVerified && senderMatches,
    saved: saved
      ? {
          eventId: saved.event_id,
          sequence: saved.sequence,
          selfStatus: saved.self_status,
          cancelled: Boolean(saved.cancelled),
          role: saved.role,
        }
      : null,
    stale: isStale,
    reply: answering
      ? { email: answering.email, name: answering.name, status: answering.status }
      : null,
    conflicts: (
      overlaps!.results as { id: string; title: string; starts_at: string; ends_at: string }[]
    )
      .filter((row) => row.id !== saved?.event_id)
      .slice(0, 5)
      .map((row) => ({ id: row.id, title: row.title, start: row.starts_at, end: row.ends_at })),
  };
  return { view, saved, self, series, occurrence };
}

export async function readInvitation(
  env: AppBindings,
  organizationId: string,
  mailId: string,
  viewerZone?: string,
) {
  const loaded = await load(env, organizationId, mailId);
  return loaded ? (await describe(env, organizationId, loaded, viewerZone)).view : null;
}

async function reviewed(
  env: AppBindings,
  organizationId: string,
  mailId: string,
  body: { uid: string; sequence: number; timezone: string },
) {
  const loaded = await load(env, organizationId, mailId);
  if (!loaded) throw new HTTPException(404, { message: "This message has no invitation." });
  const described = await describe(env, organizationId, loaded, body.timezone);
  if (described.view.uid !== body.uid || described.view.sequence !== body.sequence) throw stale();
  return { ...loaded, ...described };
}

const ANSWER: Record<InvitationResponse, { subject: string; verb: string }> = {
  accepted: { subject: "Accepted", verb: "accepted" },
  tentative: { subject: "Maybe", verb: "tentatively accepted" },
  declined: { subject: "Declined", verb: "declined" },
};

/**
 * Whether the reply drafted under `requestId` has left Drafts: sent, or moved
 * or deleted by a person (a retry could not resume it). False while no draft
 * exists or it is still in Drafts: unsent, refused, or with an unknown send,
 * which the client resumes or reports without sending it twice.
 */
async function replyLeft(db: D1Database, organizationId: string, requestId: string) {
  const row = await db
    .prepare(
      `SELECT m.folder FROM mail_draft_creation c LEFT JOIN mail m ON m.id=c.mail_id AND m.organization_id=c.organization_id
       WHERE c.organization_id=? AND c.request_id=? AND c.state='created' LIMIT 1`,
    )
    .bind(organizationId, requestId)
    .first<{ folder: string | null }>();
  return Boolean(row && row.folder !== "drafts");
}

/**
 * Saves this workspace's answer to an invitation and, unless it declines, the
 * event. A saved event's fields change only for a newer version from its
 * organizer; answering the version already saved changes the answer alone.
 * Returns the reply for the invited mailbox to send, only when the invitation
 * verifiably comes from its organizer and the answer changed: the same answer
 * again tells the organizer nothing new, also for a newer version that still
 * lists that answer for the invited address.
 */
export async function respondToInvitation(
  env: AppBindings,
  organizationId: string,
  mailId: string,
  body: { uid: string; sequence: number; timezone: string; response: InvitationResponse },
  now = Date.now(),
) {
  const { view, saved, self, series, event, mail } = await reviewed(
    env,
    organizationId,
    mailId,
    body,
  );
  if (view.method !== "request" || view.occurrenceOnly)
    throw new HTTPException(409, { message: "This message is not an invitation to answer." });
  if (view.stale)
    throw new HTTPException(409, {
      message: "A newer version of this invitation is already in the calendar.",
    });
  if (saved?.role === "organizer")
    throw new HTTPException(409, { message: "This is your own event." });
  if (!view.canAnswer) throw notOrganizer();
  // False when this workspace's answer stays what the organizer already knows:
  // the same answer it gave before, either listed for the invited address by
  // this version (the organizer updated it without asking again) or carried by
  // a reply to this version that already left Drafts. A reply not drafted yet
  // or still in Drafts (refused, failed or unknown) is returned again with the
  // same IDs, so a retry resumes it and never sends it twice. A cancelled event
  // answered again, or a newer version that resets the answer, is a change.
  const invitedAs = view.guests.find(
    (guest) => guest.email === (self?.address ?? "").toLowerCase(),
  )?.status;
  const same =
    saved?.role === "attendee" &&
    !saved.cancelled &&
    saved.self_status === body.response &&
    (invitedAs === body.response || saved.sequence === view.sequence);
  // Each change of answer is a new reply round with its own IDs, so Accepted,
  // Maybe, Accepted again sends a second Accepted; the same answer keeps its
  // round. Round 0 keeps the IDs replies had before rounds were stored.
  const round = same ? saved.reply_round : saved ? saved.reply_round + 1 : 0;
  const ids = await messageIds(
    "reply",
    organizationId,
    view.uid,
    view.sequence,
    body.response,
    ...(round ? [round] : []),
  );
  const changed =
    !same ||
    (invitedAs !== body.response && !(await replyLeft(env.DB, organizationId, ids.requestId)));
  const db = env.DB,
    organizer = view.organizer ?? { email: "", name: "" },
    selfEmail = (self?.address ?? "").toLowerCase(),
    guestEmails = JSON.stringify(view.guests.map((guest) => guest.email));
  let eventId = saved?.event_id ?? null;
  const guestRows = (target: string, guard: string, guardValues: (string | number)[]) =>
    view.guests.map((guest) =>
      db
        .prepare(
          `INSERT INTO calendar_event_attendee(id,organization_id,event_id,email,name,role,status) SELECT ?,?,?,?,?,?,? WHERE ${guard} ON CONFLICT(event_id,email) DO UPDATE SET name=excluded.name,role=excluded.role,status=excluded.status`,
        )
        .bind(
          crypto.randomUUID(),
          organizationId,
          target,
          guest.email,
          guest.name,
          guest.role,
          guest.email === selfEmail ? body.response : guest.status,
          ...guardValues,
        ),
    );

  if (body.response === "declined") {
    // The answer stays with its message: deleting the message for good removes it.
    const kept = await db
      .prepare(
        `INSERT INTO calendar_event_meeting(id,organization_id,event_id,uid,sequence,role,organizer_email,organizer_name,self_email,self_status,cancelled,declined_mail_id,reply_round,updated_at)
         VALUES(?,?,NULL,?,?,'attendee',?,?,?,'declined',0,?,?,?)
         ON CONFLICT(organization_id,uid) DO UPDATE SET event_id=NULL,self_status='declined',declined_mail_id=excluded.declined_mail_id,reply_round=excluded.reply_round,updated_at=excluded.updated_at
         WHERE calendar_event_meeting.role='attendee' AND calendar_event_meeting.sequence<=excluded.sequence
           AND (calendar_event_meeting.organizer_email='' OR calendar_event_meeting.organizer_email=excluded.organizer_email)`,
      )
      .bind(
        saved?.id ?? crypto.randomUUID(),
        organizationId,
        view.uid,
        saved?.sequence ?? view.sequence,
        organizer.email,
        organizer.name,
        selfEmail,
        mail.id,
        round,
        now,
      )
      .run();
    if (!kept.meta.changes) throw stale();
    if (eventId) await removeEvent(createDb(db), organizationId, eventId, env, "all");
    eventId = null;
  } else if (saved?.event_id && view.sequence === saved.sequence) {
    // The version already saved: only the answer changes; the event keeps the person's edits.
    const answered = await db.batch([
      db
        .prepare(
          "UPDATE calendar_event_meeting SET self_status=?,reply_round=?,updated_at=? WHERE id=? AND organization_id=? AND role='attendee' AND sequence=? AND event_id=?",
        )
        .bind(body.response, round, now, saved.id, organizationId, saved.sequence, saved.event_id),
      db
        .prepare(
          "UPDATE calendar_event_attendee SET status=? WHERE event_id=? AND organization_id=? AND email=? AND EXISTS(SELECT 1 FROM calendar_event_meeting WHERE id=? AND updated_at=? AND self_status=?)",
        )
        .bind(
          body.response,
          saved.event_id,
          organizationId,
          selfEmail,
          saved.id,
          now,
          body.response,
        ),
    ]);
    if (!answered[0]!.meta.changes) throw stale();
  } else if (saved?.event_id) {
    // A newer version from the organizer (checked by `canAnswer`): the event,
    // its reminders, its guests and the version move together or not at all.
    const current = await ownedEvent(createDb(db), organizationId, saved.event_id);
    if (series && !current.recurrenceRule) await assertRoomForSeries(createDb(db), organizationId);
    const before = `EXISTS(SELECT 1 FROM calendar_event_meeting WHERE id=? AND organization_id=? AND role='attendee' AND sequence=? AND organizer_email=?)`,
      beforeValues = [saved.id, organizationId, saved.sequence, saved.organizer_email],
      after = `EXISTS(SELECT 1 FROM calendar_event_meeting WHERE id=? AND organization_id=? AND sequence=? AND updated_at=?)`,
      afterValues = [saved.id, organizationId, view.sequence, now];
    const results = await db.batch([
      // Reminders follow the new time; one that already fired for it stays fired.
      ...current.reminders.map((offset) =>
        db
          .prepare(
            `UPDATE calendar_event_reminder SET fire_at=CASE WHEN fired_start=? THEN NULL ELSE ? END WHERE event_id=? AND organization_id=? AND offset_minutes=? AND ${before}`,
          )
          .bind(
            view.start,
            pendingFireAt(view, offset, now),
            saved.event_id,
            organizationId,
            offset,
            ...beforeValues,
          ),
      ),
      db
        .prepare(
          `UPDATE calendar_event SET title=?,starts_at=?,ends_at=?,timezone=?,location=?,recurrence_rule=?,series_until=?,recurrence_exdates=?,revision=revision+1 WHERE id=? AND organization_id=? AND ${before}`,
        )
        .bind(
          view.title,
          view.start,
          view.end,
          view.timezone,
          view.location,
          series?.rule ?? null,
          series?.until ?? null,
          series?.exdates ?? "",
          saved.event_id,
          organizationId,
          ...beforeValues,
        ),
      db
        .prepare(
          `UPDATE calendar_event_meeting SET sequence=?,self_status=?,cancelled=0,organizer_name=?,self_email=?,reply_round=?,updated_at=? WHERE id=? AND organization_id=? AND role='attendee' AND sequence=? AND organizer_email=?`,
        )
        .bind(view.sequence, body.response, organizer.name, selfEmail, round, now, ...beforeValues),
      db
        .prepare(
          `DELETE FROM calendar_event_attendee WHERE event_id=? AND organization_id=? AND ${after} AND email NOT IN (SELECT value FROM json_each(?))`,
        )
        .bind(saved.event_id, organizationId, ...afterValues, guestEmails),
      ...guestRows(saved.event_id, after, afterValues),
    ]);
    if (!results[current.reminders.length + 1]!.meta.changes) throw stale();
  } else {
    // First time in the calendar (or declined before): a new event, written only
    // while no other version of this invitation holds one.
    if (series) await assertRoomForSeries(createDb(db), organizationId);
    const fresh = crypto.randomUUID(),
      meetingId = saved?.id ?? crypto.randomUUID();
    const linked = `EXISTS(SELECT 1 FROM calendar_event_meeting WHERE id=? AND event_id=? AND updated_at=?)`,
      linkedValues = [meetingId, fresh, now];
    await db.batch([
      db
        .prepare(
          `INSERT INTO calendar_event(id,organization_id,title,starts_at,ends_at,timezone,location,source_mail_id,recurrence_rule,series_until,recurrence_exdates)
           SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM calendar_event_meeting WHERE organization_id=? AND uid=?
             AND (event_id IS NOT NULL OR role<>'attendee' OR sequence>? OR (organizer_email<>'' AND organizer_email<>?)))`,
        )
        .bind(
          fresh,
          organizationId,
          view.title,
          view.start,
          view.end,
          view.timezone,
          view.location,
          mail.id,
          series?.rule ?? null,
          series?.until ?? null,
          series?.exdates ?? "",
          organizationId,
          view.uid,
          view.sequence,
          organizer.email,
        ),
      db
        .prepare(
          `INSERT INTO calendar_event_meeting(id,organization_id,event_id,uid,sequence,role,organizer_email,organizer_name,self_email,self_status,cancelled,reply_round,updated_at)
           SELECT ?,?,?,?,?,'attendee',?,?,?,?,0,?,? WHERE EXISTS(SELECT 1 FROM calendar_event WHERE id=? AND organization_id=?)
           ON CONFLICT(organization_id,uid) DO UPDATE SET event_id=excluded.event_id,sequence=excluded.sequence,organizer_email=excluded.organizer_email,
             organizer_name=excluded.organizer_name,self_email=excluded.self_email,self_status=excluded.self_status,cancelled=0,declined_mail_id=NULL,reply_round=excluded.reply_round,updated_at=excluded.updated_at
           WHERE calendar_event_meeting.event_id IS NULL AND calendar_event_meeting.role='attendee' AND calendar_event_meeting.sequence<=excluded.sequence`,
        )
        .bind(
          meetingId,
          organizationId,
          fresh,
          view.uid,
          view.sequence,
          organizer.email,
          organizer.name,
          selfEmail,
          body.response,
          round,
          now,
          fresh,
          organizationId,
        ),
      ...guestRows(fresh, linked, linkedValues),
    ]);
    const written = await db
      .prepare(
        "SELECT 1 AS linked FROM calendar_event_meeting WHERE organization_id=? AND uid=? AND event_id=?",
      )
      .bind(organizationId, view.uid, fresh)
      .first<{ linked: number }>();
    if (!written) {
      // Another version won the race; an event this request created must not stay.
      await db
        .prepare(
          "DELETE FROM calendar_event WHERE id=? AND organization_id=? AND NOT EXISTS(SELECT 1 FROM calendar_event_meeting WHERE event_id=?)",
        )
        .bind(fresh, organizationId, fresh)
        .run();
      throw stale();
    }
    eventId = fresh;
  }

  const answer = ANSWER[body.response];
  // A reply carries this address and the invitation's text to the organizer it
  // names, so it is prepared only when that organizer verifiably sent the message,
  // and only when the answer changed.
  const reply: CalendarMessage | null =
    changed && self && view.organizer && view.senderVerified && view.senderMatches
      ? {
          mailboxId: self.id,
          to: view.organizer.email,
          subject: clean(`${answer.subject}: ${view.title}`, 300),
          text: `${self.address} has ${answer.verb} this invitation.\n\n${view.title}\n${reminderWhen(view)}${view.location ? `\n${view.location}` : ""}\n`,
          ics: serializeCalendar(
            {
              method: "REPLY",
              events: [
                {
                  uid: event.uid,
                  sequence: event.sequence,
                  start: event.start,
                  end: event.end,
                  summary: view.title,
                  organizer: {
                    email: view.organizer.email,
                    name: view.organizer.name || undefined,
                  },
                  attendees: [{ email: selfEmail, name: self.name, status: body.response }],
                },
              ],
            },
            { now: stampOf(now) },
          ),
          replyToId: mail.id,
          ids,
        }
      : null;
  return {
    event: eventId ? toEvent(await ownedEvent(createDb(db), organizationId, eventId)) : null,
    changed,
    reply,
  };
}

/**
 * Applies what the person reviewed in the reader: an organizer's cancellation,
 * an organizer's change to one date of a repeating event, or a guest's answer.
 * Each is refused unless the message verifiably comes from the right sender.
 */
export async function applyInvitation(
  env: AppBindings,
  organizationId: string,
  mailId: string,
  body: { uid: string; sequence: number; timezone: string },
  now = Date.now(),
) {
  const { view, saved, occurrence, event, mail } = await reviewed(
    env,
    organizationId,
    mailId,
    body,
  );
  const db = env.DB;
  if (view.method === "request" || view.method === "cancel") {
    if (!saved?.event_id || saved.role !== "attendee")
      throw new HTTPException(409, { message: "This event is not in the calendar." });
    if (view.stale)
      throw new HTTPException(409, {
        message: "A newer version of this invitation is already in the calendar.",
      });
    if (!view.fromOrganizer) throw notOrganizer();
    if (view.occurrenceOnly) {
      // One date of a repeating event, through the series' own exceptions.
      if (!occurrence)
        throw new HTTPException(409, {
          message: "This date is not part of a repeating event in the calendar.",
        });
      const id = `${occurrence.eventId}~${occurrence.key}`,
        row = await ownedEvent(createDb(db), organizationId, occurrence.eventId);
      if (view.method === "cancel") {
        await removeEvent(createDb(db), organizationId, id, env, "this");
        return { event: toEvent(await ownedEvent(createDb(db), organizationId, row.id)) };
      }
      return {
        event: await editEvent(createDb(db), organizationId, id, {
          title: view.title,
          start: view.start,
          end: view.end,
          timezone: view.timezone,
          location: view.location,
          attendees: row.attendees,
          sourceMailId: row.sourceMailId,
          revision: row.revision,
          scope: "this",
        }),
      };
    }
    if (view.method !== "cancel" || !view.canApply)
      throw new HTTPException(409, { message: "There is nothing to apply from this message." });
    const marked = await db
      .prepare(
        "UPDATE calendar_event_meeting SET cancelled=1,sequence=?,updated_at=? WHERE id=? AND organization_id=? AND role='attendee' AND sequence<=? AND organizer_email=?",
      )
      .bind(view.sequence, now, saved.id, organizationId, view.sequence, saved.organizer_email)
      .run();
    if (!marked.meta.changes) throw stale();
    return { event: toEvent(await ownedEvent(createDb(db), organizationId, saved.event_id)) };
  }
  if (view.method === "reply") {
    if (!saved?.event_id || saved.role !== "organizer" || !view.reply)
      throw new HTTPException(409, { message: "This answer is not for one of your events." });
    if (!view.senderMatches)
      throw new HTTPException(409, {
        message: "This answer was not sent from the guest's own address.",
      });
    if (!view.senderVerified)
      throw new HTTPException(409, {
        message: "The sender could not be verified, so this answer is not recorded.",
      });
    if (view.stale)
      throw new HTTPException(409, {
        message: "This answers an earlier version of the invitation.",
      });
    // An answer is dated by the guest's own stamp; an older one never replaces a newer one.
    const stamp = Date.parse(event.stamp ?? "") || Date.parse(mail.receivedAt) || now;
    const changed = await db
      .prepare(
        "UPDATE calendar_event_attendee SET status=?,responded_at=? WHERE event_id=? AND organization_id=? AND email=? AND (responded_at IS NULL OR responded_at<?)",
      )
      .bind(view.reply.status, stamp, saved.event_id, organizationId, view.reply.email, stamp)
      .run();
    if (!changed.meta.changes) {
      const guest = await db
        .prepare(
          "SELECT 1 AS found FROM calendar_event_attendee WHERE event_id=? AND organization_id=? AND email=?",
        )
        .bind(saved.event_id, organizationId, view.reply.email)
        .first<{ found: number }>();
      throw new HTTPException(409, {
        message: guest
          ? "A newer answer from this guest is already recorded."
          : "This person is not a guest of the event.",
      });
    }
    return { event: toEvent(await ownedEvent(createDb(db), organizationId, saved.event_id)) };
  }
  throw new HTTPException(409, { message: "There is nothing to apply from this message." });
}

/** Replaces an event's guests, keeping the answers of people who stay. */
export async function replaceEventGuests(
  env: AppBindings,
  organizationId: string,
  eventId: string,
  body: {
    guests: { email: string; name: string; role: "required" | "optional" }[];
    revision: number;
  },
) {
  // Guests belong to the whole event, also when one occurrence was opened.
  eventId = splitEventId(eventId).id;
  const db = env.DB,
    current = await ownedEvent(createDb(db), organizationId, eventId);
  if (current.meeting?.role === "attendee")
    throw new HTTPException(409, { message: "Only the organizer can change the guests." });
  const guests = [...new Map(body.guests.map((guest) => [guest.email, guest])).values()];
  const unchanged =
    "EXISTS(SELECT 1 FROM calendar_event WHERE id=? AND organization_id=? AND revision=?)";
  const guard = [eventId, organizationId, body.revision];
  const results = await db.batch([
    db
      .prepare(
        `DELETE FROM calendar_event_attendee WHERE event_id=? AND organization_id=? AND ${unchanged} AND email NOT IN (SELECT value FROM json_each(?))`,
      )
      .bind(eventId, organizationId, ...guard, JSON.stringify(guests.map((g) => g.email))),
    ...guests.map((guest) =>
      db
        .prepare(
          `INSERT INTO calendar_event_attendee(id,organization_id,event_id,email,name,role) SELECT ?,?,?,?,?,? WHERE ${unchanged} ON CONFLICT(event_id,email) DO UPDATE SET name=excluded.name,role=excluded.role`,
        )
        .bind(
          crypto.randomUUID(),
          organizationId,
          eventId,
          guest.email,
          guest.name,
          guest.role,
          ...guard,
        ),
    ),
    db
      .prepare(
        "UPDATE calendar_event SET revision=revision+1 WHERE id=? AND organization_id=? AND revision=? RETURNING id",
      )
      .bind(...guard),
  ]);
  if (!results.at(-1)!.results.length)
    throw new HTTPException(409, {
      message: "This event changed. Reopen it to review the latest version before saving.",
    });
  return { event: toEvent(await ownedEvent(createDb(db), organizationId, eventId)) };
}

type EventRow = Awaited<ReturnType<typeof ownedEvent>>;
const keyTime = (key: string, zone: string): IcsTime | null => {
  try {
    const parsed = parseBasicTime(key);
    if (parsed.kind === "date") return null;
    return parsed.kind === "utc"
      ? { kind: "utc", local: parsed.local }
      : { kind: "zoned", local: parsed.local, zone };
  } catch {
    return null;
  }
};
/** An event's times as iCalendar values: dates for all-day, its zone otherwise. */
function icsTimes(event: { start: string; end: string; timezone: string }) {
  const zone = validZone(event.timezone);
  const at = (instant: string): IcsTime => {
    const time = instantToIcsTime(Date.parse(instant), zone);
    return isAllDayEvent(event) && "local" in time
      ? { kind: "date", date: time.local.slice(0, 10) }
      : time;
  };
  return { start: at(event.start), end: at(event.end), zone };
}

/**
 * Prepares the invitation, update or cancellation for an event's guests. The
 * event becomes one this workspace organizes from the chosen mailbox, but
 * nothing is recorded as sent: `confirmEventInvitations` does that once the
 * send was accepted, so a refused or failed send leaves the event uninvited
 * and a retry carries the same version and the same request identities.
 */
export async function prepareEventInvitations(
  env: AppBindings,
  organizationId: string,
  userId: string,
  eventId: string,
  body: { kind: "request" | "cancel"; mailboxId: string; revision: number; guest?: string },
  now = Date.now(),
) {
  eventId = splitEventId(eventId).id;
  const db = env.DB,
    event: EventRow = await ownedEvent(createDb(db), organizationId, eventId);
  if (event.revision !== body.revision)
    throw new HTTPException(409, {
      message: "This event changed. Reopen it to review the latest version before sending.",
    });
  if (event.meeting?.role === "attendee")
    throw new HTTPException(409, { message: "Only the organizer can send invitations." });
  const removed = body.guest?.toLowerCase(),
    all = event.guests ?? [],
    guests: EventGuest[] = removed
      ? [{ email: removed, name: "", role: "required", status: "needs-action" }]
      : all;
  if (removed && (body.kind !== "cancel" || all.some((guest) => guest.email === removed)))
    throw new HTTPException(409, {
      message: "Only a guest who was removed can get a cancellation of their own.",
    });
  if (!guests.length) throw new HTTPException(409, { message: "Add guests first." });
  // One message must be able to carry every guest, or nobody is invited.
  if (
    guests.length > PUBLIC_MAIL_LIMITS.recipientsPerMessage &&
    (await publicSendingLimited(env, organizationId, userId))
  )
    throw new HTTPException(422, {
      message: `An invitation from this address can go to at most ${PUBLIC_MAIL_LIMITS.recipientsPerMessage} guests. Remove some guests first.`,
    });
  const box = await db
    .prepare("SELECT id,address,name FROM mailbox WHERE id=? AND organization_id=?")
    .bind(body.mailboxId, organizationId)
    .first<{ id: string; address: string; name: string }>();
  if (!box) throw new HTTPException(404, { message: "Mailbox not found." });
  const address = box.address.toLowerCase();
  // The identity exists before anything is sent; `sent_sequence` stays empty.
  await db
    .prepare(
      `INSERT INTO calendar_event_meeting(id,organization_id,event_id,uid,sequence,role,organizer_email,organizer_name,self_email,self_status,cancelled,updated_at)
       SELECT ?,?,?,?,0,'organizer',?,?,?,'accepted',0,? WHERE EXISTS(SELECT 1 FROM calendar_event WHERE id=? AND organization_id=? AND revision=?)
       ON CONFLICT(organization_id,uid) DO NOTHING`,
    )
    .bind(
      crypto.randomUUID(),
      organizationId,
      eventId,
      `${eventId}@senlo`,
      address,
      box.name,
      address,
      now,
      eventId,
      organizationId,
      body.revision,
    )
    .run();
  const meeting = await db
    .prepare(
      "SELECT uid,sequence,sent_sequence FROM calendar_event_meeting WHERE event_id=? AND organization_id=? AND role='organizer'",
    )
    .bind(eventId, organizationId)
    .first<{ uid: string; sequence: number; sent_sequence: number | null }>();
  if (!meeting) throw stale();
  if (removed && meeting.sent_sequence === null)
    throw new HTTPException(409, { message: "No invitation was sent for this event." });
  // The first invitation is version 0; each later accepted send is a new version.
  // A removed guest's cancellation leaves the event's version alone.
  const cancelled = body.kind === "cancel",
    sequence = removed
      ? meeting.sequence
      : meeting.sent_sequence === null
        ? meeting.sequence
        : meeting.sequence + 1;
  const times = icsTimes(event),
    organizer = { email: address, name: box.name || undefined },
    attendees = guests.map((guest) => ({
      email: guest.email,
      name: guest.name || undefined,
      role: guest.role,
      status: guest.status,
      rsvp: !cancelled,
    }));
  const invitation: IcsEventInput = {
    uid: meeting.uid,
    sequence,
    summary: event.title,
    location: event.location,
    start: times.start,
    end: times.end,
    status: cancelled ? "cancelled" : "confirmed",
    organizer,
    attendees,
  };
  const events: IcsEventInput[] = [invitation];
  if (event.recurrenceRule) {
    // The whole series: its rule, the dates removed from it, and each date that
    // was changed on its own as an override of that date.
    invitation.rule = parseRecurrenceRule(event.recurrenceRule);
    invitation.exdates = splitExceptions(event.recurrenceExdates).flatMap(
      (key) => keyTime(key, times.zone) ?? [],
    );
    const overrides = await db
      .prepare(
        "SELECT title,starts_at,ends_at,timezone,location,recurrence_id FROM calendar_event WHERE series_id=? AND organization_id=? AND recurrence_id IS NOT NULL ORDER BY starts_at LIMIT 200",
      )
      .bind(eventId, organizationId)
      .all<{
        title: string;
        starts_at: string;
        ends_at: string;
        timezone: string;
        location: string;
        recurrence_id: string;
      }>();
    for (const row of overrides.results) {
      const recurrenceId = keyTime(row.recurrence_id, times.zone);
      if (!recurrenceId) continue;
      const own = icsTimes({ start: row.starts_at, end: row.ends_at, timezone: row.timezone });
      events.push({
        uid: meeting.uid,
        sequence,
        recurrenceId,
        summary: row.title,
        location: row.location,
        start: own.start,
        end: own.end,
        status: cancelled ? "cancelled" : "confirmed",
        organizer,
        attendees,
      });
    }
  }
  const subject = cancelled
    ? "Cancelled"
    : meeting.sent_sequence === null
      ? "Invitation"
      : "Updated invitation";
  const to = guests.map((guest) => guest.email).join(", "),
    ics = serializeCalendar(
      { method: cancelled ? "CANCEL" : "REQUEST", events },
      { now: stampOf(now) },
    );
  const message: CalendarMessage = {
    mailboxId: box.id,
    to,
    subject: clean(`${subject}: ${event.title}`, 300),
    text: cancelled
      ? `${clean(event.title, 200)} has been cancelled.\n\n${reminderWhen(event)}\n`
      : `${clean(box.name || box.address, 120)} invites you to:\n\n${clean(event.title, 200)}\n${reminderWhen(event)}${event.location ? `\n${clean(event.location, 500)}` : ""}${event.recurrenceRule ? "\nThis event repeats." : ""}\n\nAnswer from your calendar or mail app; the attached invite.ics carries the details.\n`,
    ics,
    replyToId: null,
    // The same guests, version and content are the same request.
    ids: await messageIds(
      "invite",
      organizationId,
      meeting.uid,
      body.kind,
      sequence,
      box.id,
      to,
      ics,
    ),
  };
  return { event: toEvent(event), message, sequence };
}

/**
 * Records an invitation, update or cancellation as sent, only when the send
 * attempt this workspace made for it was accepted by the provider.
 */
export async function confirmEventInvitations(
  env: AppBindings,
  organizationId: string,
  eventId: string,
  body: { kind: "request" | "cancel"; sequence: number; intentId: string },
  now = Date.now(),
) {
  eventId = splitEventId(eventId).id;
  const db = env.DB;
  await ownedEvent(createDb(db), organizationId, eventId);
  const attempt = await db
    .prepare("SELECT state FROM mail_send_attempt WHERE id=? AND organization_id=?")
    .bind(body.intentId, organizationId)
    .first<{ state: string }>();
  if (attempt?.state !== "accepted")
    throw new HTTPException(409, {
      message: "This invitation is not confirmed as sent. Check its status in Sent or Drafts.",
    });
  // Only the next version, or the first, can be recorded; a repeat changes nothing.
  await db
    .prepare(
      `UPDATE calendar_event_meeting SET sequence=?,sent_sequence=?,cancelled=?,updated_at=? WHERE event_id=? AND organization_id=? AND role='organizer'
       AND ((sent_sequence IS NULL AND sequence=?) OR (sent_sequence IS NOT NULL AND sequence+1=?))`,
    )
    .bind(
      body.sequence,
      body.sequence,
      body.kind === "cancel" ? 1 : 0,
      now,
      eventId,
      organizationId,
      body.sequence,
      body.sequence,
    )
    .run();
  return { event: toEvent(await ownedEvent(createDb(db), organizationId, eventId)) };
}
