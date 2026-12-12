import { and, asc, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import * as c from "../core/contracts/calendars.ts";
import type { Database } from "./db/client.ts";
import { calendar, calendarEvent, calendarFeed, calendarHidden } from "./db/schema/index.ts";
import {
  erasureEntry,
  flushAfterCommit,
  journalInsert,
  type JournalBindings,
} from "./erasure-journal.ts";

type Row = typeof calendar.$inferSelect;
const notFound = () => new HTTPException(404, { message: "Calendar not found." });
const conflict = () =>
  new HTTPException(409, { message: "Calendars changed. Refresh before trying again." });

/** Owners and admins change calendars; the write rechecks the role itself, so
 * a concurrent demotion cannot save one (as mail filters do). */
const admin = (orgId: string, userId: string) =>
  sql`EXISTS(SELECT 1 FROM member m WHERE m.organization_id=${orgId} AND m.user_id=${userId}
    AND (instr(','||m.role||',',',owner,')>0 OR instr(','||m.role||',',',admin,')>0))`;

const view = (row: Row, hidden: ReadonlySet<string>): c.Calendar => {
  const id = row.isDefault ? c.DEFAULT_CALENDAR_ID : row.id;
  return {
    id,
    name: row.name,
    color: (c.CALENDAR_COLORS as readonly string[]).includes(row.color)
      ? (row.color as c.CalendarColor)
      : c.DEFAULT_CALENDAR_COLOR,
    isDefault: row.isDefault,
    revision: row.revision,
    hidden: hidden.has(id),
  };
};
const builtIn = (hidden: ReadonlySet<string>): c.Calendar => ({
  id: c.DEFAULT_CALENDAR_ID,
  name: c.DEFAULT_CALENDAR_NAME,
  color: c.DEFAULT_CALENDAR_COLOR,
  isDefault: true,
  revision: 0,
  hidden: hidden.has(c.DEFAULT_CALENDAR_ID),
});

/** The default calendar first, then the others in creation order. */
export async function listCalendars(db: Database, orgId: string, userId: string) {
  const [rows, hiddenRows] = await db.batch([
    db
      .select()
      .from(calendar)
      .where(eq(calendar.organizationId, orgId))
      .orderBy(asc(calendar.position), asc(calendar.id))
      .limit(c.MAX_CALENDARS + 1),
    db
      .select({ key: calendarHidden.calendarKey })
      .from(calendarHidden)
      .where(and(eq(calendarHidden.organizationId, orgId), eq(calendarHidden.userId, userId)))
      .limit(c.MAX_CALENDARS + 1),
  ]);
  const hidden = new Set(hiddenRows.map((row) => row.key));
  const named = rows.find((row) => row.isDefault);
  return [
    named ? view(named, hidden) : builtIn(hidden),
    ...rows.filter((row) => !row.isDefault).map((row) => view(row, hidden)),
  ];
}

/** The stored value for an event's calendar: null for the default calendar,
 * otherwise the id only while that calendar is this workspace's. A calendar
 * removed in between leaves the event in the default calendar. */
export function calendarReference(orgId: string, id: string | null | undefined) {
  return !id || id === c.DEFAULT_CALENDAR_ID
    ? null
    : sql<
        string | null
      >`(SELECT id FROM calendar WHERE id=${id} AND organization_id=${orgId} AND is_default=0)`;
}

/** Refuses a calendar id of another workspace or one that no longer exists. */
export async function assertCalendar(db: Database, orgId: string, id: string | null | undefined) {
  if (!id || id === c.DEFAULT_CALENDAR_ID) return;
  const [row] = await db
    .select({ id: calendar.id })
    .from(calendar)
    .where(
      and(eq(calendar.id, id), eq(calendar.organizationId, orgId), eq(calendar.isDefault, false)),
    )
    .limit(1);
  if (!row) throw notFound();
}

async function readOne(db: Database, orgId: string, userId: string, id: string) {
  const found = (await listCalendars(db, orgId, userId)).find((item) => item.id === id);
  if (!found) throw notFound();
  return found;
}

export async function createCalendar(
  db: Database,
  orgId: string,
  userId: string,
  input: z.output<typeof c.createCalendar.body>,
) {
  // The id is global: a calendar of another workspace under it is a conflict, never a read.
  const saved = async () =>
    (await db.select().from(calendar).where(eq(calendar.id, input.id)).limit(1))[0];
  const same = (row: Row) =>
    row.organizationId === orgId &&
    !row.isDefault &&
    row.name === input.name &&
    row.color === input.color;
  const existing = await saved();
  if (existing) {
    if (!same(existing)) throw conflict();
    return readOne(db, orgId, userId, existing.id);
  }
  const [created] = await db
    .insert(calendar)
    .select(
      sql`SELECT ${input.id}, ${orgId}, ${input.name}, ${input.color}, 0,
        coalesce((SELECT max(position) FROM calendar WHERE organization_id=${orgId}), 0) + 1, 0, ${Date.now()}
        WHERE (SELECT count(*) FROM calendar WHERE organization_id=${orgId} AND is_default=0) < ${c.MAX_CALENDARS}
        AND ${admin(orgId, userId)}`,
    )
    .onConflictDoNothing()
    .returning();
  if (created) return view(created, new Set());
  const raced = await saved();
  if (raced && same(raced)) return readOne(db, orgId, userId, raced.id);
  if (raced) throw conflict();
  const [{ count } = { count: 0 }] = await db
    .select({ count: sql<number>`count(*)` })
    .from(calendar)
    .where(and(eq(calendar.organizationId, orgId), eq(calendar.isDefault, false)));
  throw new HTTPException(409, {
    message:
      count >= c.MAX_CALENDARS
        ? `This workspace supports at most ${c.MAX_CALENDARS} calendars. Remove one first.`
        : "Calendars changed. Refresh before trying again.",
  });
}

/** Renames or recolours a calendar. The default calendar gets its row on the
 * first change; before that it reads as revision 0. */
export async function updateCalendar(
  db: Database,
  orgId: string,
  userId: string,
  id: string,
  input: z.output<typeof c.updateCalendar.body>,
) {
  if (id === c.DEFAULT_CALENDAR_ID) {
    if (input.revision === 0) {
      const [created] = await db
        .insert(calendar)
        .select(
          sql`SELECT ${crypto.randomUUID()}, ${orgId}, ${input.name}, ${input.color}, 1, 0, 1, ${Date.now()}
            WHERE ${admin(orgId, userId)}
            AND NOT EXISTS(SELECT 1 FROM calendar WHERE organization_id=${orgId} AND is_default=1)`,
        )
        .onConflictDoNothing()
        .returning({ id: calendar.id });
      const now = await readOne(db, orgId, userId, id);
      // An exact retry of the first change finds its own row.
      if (!created && !(now.revision === 1 && now.name === input.name && now.color === input.color))
        throw conflict();
      return now;
    }
    const [updated] = await db
      .update(calendar)
      .set({ name: input.name, color: input.color, revision: input.revision + 1 })
      .where(
        and(
          eq(calendar.organizationId, orgId),
          eq(calendar.isDefault, true),
          eq(calendar.revision, input.revision),
          admin(orgId, userId),
        ),
      )
      .returning({ id: calendar.id });
    if (!updated) throw conflict();
    return readOne(db, orgId, userId, id);
  }
  const [row] = await db
    .update(calendar)
    .set({ name: input.name, color: input.color, revision: input.revision + 1 })
    .where(
      and(
        eq(calendar.id, id),
        eq(calendar.organizationId, orgId),
        eq(calendar.isDefault, false),
        eq(calendar.revision, input.revision),
        admin(orgId, userId),
      ),
    )
    .returning({ id: calendar.id });
  if (!row) {
    await readOne(db, orgId, userId, id);
    throw conflict();
  }
  return readOne(db, orgId, userId, id);
}

/** Removes a calendar and returns its events to the default calendar. Each
 * person's hidden choice and subscription address for it go with it. The
 * removal is journalled (ADR 0217): a restore must not bring its name or its
 * subscription addresses back. */
export async function removeCalendar(
  db: Database,
  orgId: string,
  userId: string,
  id: string,
  revision: number,
  journalEnv?: JournalBindings,
) {
  if (id === c.DEFAULT_CALENDAR_ID)
    throw new HTTPException(422, { message: "The default calendar cannot be removed." });
  await assertCalendar(db, orgId, id);
  const current = sql`EXISTS (SELECT 1 FROM calendar WHERE id=${id} AND organization_id=${orgId} AND is_default=0 AND revision=${revision}) AND ${admin(orgId, userId)}`;
  const journal = erasureEntry("calendar_removed", { organizationId: orgId, subjects: [id] });
  const [[{ count } = { count: 0 }]] = await db.batch([
    db
      .select({ count: sql<number>`count(*)` })
      .from(calendarEvent)
      .where(and(eq(calendarEvent.organizationId, orgId), eq(calendarEvent.calendarId, id))),
  ]);
  const results = await db.batch([
    journalInsert(db, journal, current),
    db
      .update(calendarEvent)
      .set({ calendarId: null })
      .where(
        and(eq(calendarEvent.organizationId, orgId), eq(calendarEvent.calendarId, id), current),
      ),
    db
      .delete(calendarHidden)
      .where(
        and(eq(calendarHidden.organizationId, orgId), eq(calendarHidden.calendarKey, id), current),
      ),
    db
      .delete(calendarFeed)
      .where(
        and(eq(calendarFeed.organizationId, orgId), eq(calendarFeed.calendarKey, id), current),
      ),
    db
      .delete(calendar)
      .where(
        and(
          eq(calendar.id, id),
          eq(calendar.organizationId, orgId),
          eq(calendar.isDefault, false),
          eq(calendar.revision, revision),
          admin(orgId, userId),
        ),
      )
      .returning({ id: calendar.id }),
  ]);
  if (!(results.at(-1) as { id: string }[]).length) throw conflict();
  if (journalEnv) await flushAfterCommit(journalEnv, [journal]);
  return { removed: true as const, movedEvents: count };
}

/** One person's choice to show or hide a calendar in this workspace. */
export async function setCalendarHidden(
  db: Database,
  orgId: string,
  userId: string,
  id: string,
  hidden: boolean,
) {
  await assertCalendar(db, orgId, id);
  if (hidden)
    await db
      .insert(calendarHidden)
      .select(
        // Still a member, and the calendar still exists, when the row is written.
        sql`SELECT ${crypto.randomUUID()}, ${orgId}, ${userId}, ${id} WHERE EXISTS(SELECT 1 FROM member m WHERE m.organization_id=${orgId} AND m.user_id=${userId})
          AND (${id}=${c.DEFAULT_CALENDAR_ID} OR EXISTS(SELECT 1 FROM calendar WHERE id=${id} AND organization_id=${orgId} AND is_default=0))`,
      )
      .onConflictDoNothing();
  else
    await db
      .delete(calendarHidden)
      .where(
        and(
          eq(calendarHidden.organizationId, orgId),
          eq(calendarHidden.userId, userId),
          eq(calendarHidden.calendarKey, id),
        ),
      );
  return { hidden };
}
