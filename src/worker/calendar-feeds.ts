import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import * as c from "../core/contracts/calendars.ts";
import type { Database } from "./db/client.ts";
import { calendarFeed } from "./db/schema/index.ts";
import { assertCalendar, listCalendars } from "./calendars.ts";
import { calendarIcs, calendarRows } from "./calendar-transfer.ts";
import {
  erasureEntry,
  flushAfterCommit,
  journalInsert,
  type JournalBindings,
} from "./erasure-journal.ts";

/** A subscription feed holds events that end after this many days ago (ADR 0238). */
export const FEED_HISTORY_DAYS = 90;
/** 32 random bytes as base64url. */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

async function digest(token: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(bytes), (value) => value.toString(16).padStart(2, "0")).join("");
}
function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
export const feedPath = (token: string) => `/api/calendar-feeds/${token}.ics`;

/** The calendars this person has a subscription address for. Never the address. */
export async function listFeeds(db: Database, orgId: string, userId: string) {
  const rows = await db
    .select({ calendarId: calendarFeed.calendarKey, createdAt: calendarFeed.createdAt })
    .from(calendarFeed)
    .where(and(eq(calendarFeed.organizationId, orgId), eq(calendarFeed.userId, userId)))
    .limit(c.MAX_CALENDARS + 1);
  return rows;
}

const own = (orgId: string, userId: string, calendarId: string) =>
  and(
    eq(calendarFeed.organizationId, orgId),
    eq(calendarFeed.userId, userId),
    eq(calendarFeed.calendarKey, calendarId),
  );

/**
 * Creates this person's subscription address for a calendar, replacing any
 * earlier one, which stops working at once. Only the token's SHA-256 is
 * stored; the address is returned this once. Replacing is journalled, so a
 * restore cannot bring the earlier address back.
 */
export async function createFeed(
  db: Database,
  orgId: string,
  userId: string,
  calendarId: string,
  origin: string,
  journalEnv?: JournalBindings,
) {
  await assertCalendar(db, orgId, calendarId);
  const [previous] = await db
    .select({ id: calendarFeed.id })
    .from(calendarFeed)
    .where(own(orgId, userId, calendarId))
    .limit(1);
  const token = newToken(),
    id = crypto.randomUUID(),
    createdAt = Date.now();
  const journal = previous
    ? erasureEntry("calendar_feed_revoked", {
        organizationId: orgId,
        userId,
        subjects: [previous.id],
      })
    : null;
  const results = await db.batch([
    ...(journal && previous
      ? [
          journalInsert(
            db,
            journal,
            sql`EXISTS (SELECT 1 FROM calendar_feed WHERE id=${previous.id} AND organization_id=${orgId})`,
          ),
        ]
      : []),
    db.delete(calendarFeed).where(own(orgId, userId, calendarId)),
    db
      .insert(calendarFeed)
      .select(
        // Still a member, and the calendar still exists, when the row is written.
        sql`SELECT ${id}, ${orgId}, ${userId}, ${calendarId}, ${await digest(token)}, ${createdAt}
          WHERE EXISTS(SELECT 1 FROM member m WHERE m.organization_id=${orgId} AND m.user_id=${userId})
          AND (${calendarId}=${c.DEFAULT_CALENDAR_ID} OR EXISTS(SELECT 1 FROM calendar WHERE id=${calendarId} AND organization_id=${orgId} AND is_default=0))`,
      )
      .returning({ id: calendarFeed.id }),
  ] as never);
  if (!((results as unknown[]).at(-1) as { id: string }[]).length)
    throw new HTTPException(404, { message: "Calendar not found." });
  if (journal && journalEnv) await flushAfterCommit(journalEnv, [journal]);
  return { calendarId, createdAt, url: `${origin}${feedPath(token)}` };
}

/** Ends this person's subscription address for a calendar. */
export async function removeFeed(
  db: Database,
  orgId: string,
  userId: string,
  calendarId: string,
  journalEnv?: JournalBindings,
) {
  const [previous] = await db
    .select({ id: calendarFeed.id })
    .from(calendarFeed)
    .where(own(orgId, userId, calendarId))
    .limit(1);
  if (!previous) return { removed: true as const };
  const journal = erasureEntry("calendar_feed_revoked", {
    organizationId: orgId,
    userId,
    subjects: [previous.id],
  });
  await db.batch([
    journalInsert(
      db,
      journal,
      sql`EXISTS (SELECT 1 FROM calendar_feed WHERE id=${previous.id} AND organization_id=${orgId})`,
    ),
    db
      .delete(calendarFeed)
      .where(and(eq(calendarFeed.id, previous.id), own(orgId, userId, calendarId))),
  ]);
  if (journalEnv) await flushAfterCommit(journalEnv, [journal]);
  return { removed: true as const };
}

/**
 * The `.ics` text behind a subscription address, or null. The address works
 * only while its owner is still a member of the workspace, is not suspended
 * and the calendar exists; every other case reads the same as an unknown
 * token. The token is hashed before any lookup and never logged.
 */
export async function readFeed(
  d1: D1Database,
  db: Database,
  file: string,
  domain: string,
  now = Date.now(),
) {
  const token = file.endsWith(".ics") ? file.slice(0, -4) : "";
  // Hash and look up even a malformed token, so every miss costs the same.
  const hash = await digest(TOKEN.test(token) ? token : `invalid:${token.slice(0, 64)}`);
  const row = await d1
    .prepare(
      `SELECT f.organization_id AS org, f.user_id AS user, f.calendar_key AS key
       FROM calendar_feed f
       JOIN member m ON m.organization_id=f.organization_id AND m.user_id=f.user_id
       WHERE f.token_hash=?
         AND NOT EXISTS(SELECT 1 FROM operator_restriction r WHERE r.kind='account_suspension' AND r.subject_id=f.user_id AND r.lifted_at IS NULL)
         AND (f.calendar_key='default' OR EXISTS(SELECT 1 FROM calendar k WHERE k.id=f.calendar_key AND k.organization_id=f.organization_id AND k.is_default=0))`,
    )
    .bind(hash)
    .first<{ org: string; user: string; key: string }>();
  if (!row) return null;
  const calendar = (await listCalendars(db, row.org, row.user)).find((item) => item.id === row.key);
  if (!calendar) return null;
  const { events } = await calendarRows(db, row.org, row.key, {
    from: new Date(now - FEED_HISTORY_DAYS * 86_400_000).toISOString(),
  });
  return {
    organizationId: row.org,
    events: events.length,
    ics: calendarIcs(calendar.name, events, domain),
  };
}
