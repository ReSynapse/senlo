import type { Hono } from "hono";
import {
  getReminderSettings,
  listUpcomingReminders,
  putReminderSettings,
} from "../../core/contracts/calendar-reminders.ts";
import {
  readReminderSettings,
  saveReminderSettings,
  upcomingReminders,
} from "../calendar-reminders.ts";
import type { AppEnv } from "../env.ts";
import {
  rateLimit,
  requireMembership,
  requireSession,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

// ADR 0239: reminder choices are per person and workspace; the open app reads
// the reminders that are due soon and shows them itself.
export function calendarReminderRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership] as const;
  handle(app, getReminderSettings, ...guards, async (c) => ({
    settings: await readReminderSettings(
      c.env.DB,
      c.var.membership.organizationId,
      sessionUser(c).id,
    ),
  }));
  handle(
    app,
    putReminderSettings,
    ...guards,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-write"),
    async (c, { body }) => ({
      settings: await saveReminderSettings(
        c.env.DB,
        c.var.membership.organizationId,
        sessionUser(c).id,
        body,
      ),
    }),
  );
  handle(app, listUpcomingReminders, ...guards, async (c) => ({
    reminders: await upcomingReminders(
      c.env.DB,
      c.var.membership.organizationId,
      sessionUser(c).id,
    ),
  }));
}
