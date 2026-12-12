import type { Hono } from "hono";
import * as contracts from "../../core/contracts/calendar-invitations.ts";
import {
  applyInvitation,
  confirmEventInvitations,
  prepareEventInvitations,
  readInvitation,
  replaceEventGuests,
  respondToInvitation,
} from "../calendar-invitations.ts";
import type { AppEnv } from "../env.ts";
import {
  rateLimit,
  requireMembership,
  requireSession,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

// ADR 0240, 0241: invitations are read when a person opens the message and
// change the calendar only when that person acts. No route here sends mail.
export function calendarInvitationRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership] as const,
    limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-write");
  handle(app, contracts.getInvitation, ...guards, async (c, { params, query }) => ({
    invitation: await readInvitation(
      c.env,
      c.var.membership.organizationId,
      params.id,
      query.timezone,
    ),
  }));
  handle(app, contracts.respondToInvitation, ...guards, limit, (c, { params, body }) =>
    respondToInvitation(c.env, c.var.membership.organizationId, params.id, body),
  );
  handle(app, contracts.applyInvitation, ...guards, limit, (c, { params, body }) =>
    applyInvitation(c.env, c.var.membership.organizationId, params.id, body),
  );
  handle(app, contracts.putEventGuests, ...guards, limit, (c, { params, body }) =>
    replaceEventGuests(c.env, c.var.membership.organizationId, params.id, body),
  );
  handle(app, contracts.prepareEventInvitations, ...guards, limit, (c, { params, body }) =>
    prepareEventInvitations(
      c.env,
      c.var.membership.organizationId,
      sessionUser(c).id,
      params.id,
      body,
    ),
  );
  handle(app, contracts.confirmEventInvitations, ...guards, limit, (c, { params, body }) =>
    confirmEventInvitations(c.env, c.var.membership.organizationId, params.id, body),
  );
}
