import type { Hono } from "hono";
import * as c from "../../core/contracts/calendars.ts";
import type { AppEnv } from "../env.ts";
import * as calendars from "../calendars.ts";
import { exportCalendar, importCalendar } from "../calendar-transfer.ts";
import { createFeed, listFeeds, readFeed, removeFeed } from "../calendar-feeds.ts";
import {
  rateLimit,
  requireAdmin,
  requireMembership,
  requireSession,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

// ADR 0237: every member sees the workspace's calendars and chooses which to
// show; owners and admins add, rename and remove them.
export function calendarRoutes(app: Hono<AppEnv>) {
  const member = [requireSession, requireMembership] as const,
    guards = [...member, requireAdmin] as const;
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "calendars");
  handle(app, c.listCalendars, ...member, async (ctx) => ({
    calendars: await calendars.listCalendars(
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
    ),
    canManage: ctx.var.membership.role
      .split(",")
      .some((part) => part === "owner" || part === "admin"),
  }));
  handle(app, c.createCalendar, ...guards, limit, async (ctx, { body }) => {
    const calendar = await calendars.createCalendar(
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      body,
    );
    ctx.var.event.set({ calendarId: calendar.id });
    return { calendar };
  });
  handle(app, c.updateCalendar, ...guards, limit, async (ctx, { params, body }) => ({
    calendar: await calendars.updateCalendar(
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      params.id,
      body,
    ),
  }));
  handle(app, c.removeCalendar, ...guards, limit, async (ctx, { params, body }) => {
    const result = await calendars.removeCalendar(
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      params.id,
      body.revision,
      ctx.env,
    );
    ctx.var.event.set({ calendarId: params.id, calendarRemoved: true });
    return result;
  });
  // Any member may import: members already create events one by one (ADR 0238).
  handle(
    app,
    c.importCalendar,
    ...member,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "calendar-import"),
    async (ctx, { params, body }) => {
      const result = await importCalendar(
        ctx.env.DB,
        ctx.var.db,
        ctx.var.membership.organizationId,
        sessionUser(ctx).id,
        params.id,
        body,
      );
      ctx.var.event.set({
        calendarImportReview: body.review,
        calendarImported: result.imported,
        calendarImportDuplicates: result.duplicates,
      });
      return result;
    },
  );
  handle(app, c.exportCalendar, ...member, limit, async (ctx, { params }) => {
    const result = await exportCalendar(
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      params.id,
      new URL(ctx.env.APP_URL || ctx.req.url).hostname,
    );
    ctx.var.event.set({ calendarExported: result.events });
    return result;
  });
  // Subscription addresses are personal. The POST paths are sensitive requests:
  // an account with a second factor approves creating or replacing one.
  handle(app, c.listCalendarFeeds, ...member, async (ctx) => ({
    feeds: await listFeeds(ctx.var.db, ctx.var.membership.organizationId, sessionUser(ctx).id),
  }));
  handle(app, c.createCalendarFeed, ...member, limit, async (ctx, { body }) => {
    const feed = await createFeed(
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      body.calendarId,
      ctx.env.APP_URL || new URL(ctx.req.url).origin,
      ctx.env,
    );
    ctx.var.event.set({ calendarFeedCreated: true });
    return feed;
  });
  handle(app, c.removeCalendarFeed, ...member, limit, async (ctx, { body }) => {
    const result = await removeFeed(
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      body.calendarId,
      ctx.env,
    );
    ctx.var.event.set({ calendarFeedRemoved: true });
    return result;
  });
  // The subscription address itself: no session, no cookies, read-only. Every
  // miss is the same 404. Limited per client and per address.
  app.get(
    "/api/calendar-feeds/:file{.+\\.ics}",
    rateLimit((env) => env.AUTH_RATE_LIMITER, "calendar-feed"),
    async (ctx) => {
      const file = ctx.req.param("file");
      const perAddress = await ctx.env.AUTH_RATE_LIMITER.limit({
        key: `calendar-feed-address:${file.slice(0, 16)}`,
      });
      if (!perAddress.success) {
        ctx.header("Retry-After", "60");
        return ctx.text("Too many requests.", 429);
      }
      const feed = await readFeed(
        ctx.env.DB,
        ctx.var.db,
        file,
        new URL(ctx.env.APP_URL || ctx.req.url).hostname,
      );
      if (!feed) return ctx.text("Not found.", 404);
      ctx.var.event.set({ calendarFeedEvents: feed.events });
      return ctx.body(feed.ics, 200, {
        "Content-Type": "text/calendar; charset=utf-8",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      });
    },
  );
  handle(app, c.setCalendarHidden, ...member, limit, async (ctx, { params, body }) =>
    calendars.setCalendarHidden(
      ctx.var.db,
      ctx.var.membership.organizationId,
      sessionUser(ctx).id,
      params.id,
      body.hidden,
    ),
  );
}
