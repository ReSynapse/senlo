import type { Hono } from "hono";
import * as contracts from "../../core/contracts/mail-routing.ts";
import type { AppEnv } from "../env.ts";
import {
  rateLimit,
  requireAdmin,
  requireMembership,
  requireSession,
} from "../middleware/session.ts";
import { readMailRouting, writeMailRouting } from "../mail-routing.ts";
import { handle } from "./handle.ts";

export function mailRoutingRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership] as const;
  handle(app, contracts.getMailRouting, ...guards, async (c, { params }) => ({
    routing: await readMailRouting(
      c.var.db,
      c.var.membership.organizationId,
      params.id,
      c.env.MAIL_SETUP_DOMAINS,
    ),
  }));
  handle(
    app,
    contracts.updateMailRouting,
    ...guards,
    requireAdmin,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-routing"),
    async (c, { params, body }) => {
      const routing = await writeMailRouting(
        c.var.db,
        c.var.membership.organizationId,
        params.id,
        body,
        c.env.MAIL_SETUP_DOMAINS,
      );
      c.var.event.set({
        domainId: params.id,
        routingRevision: routing.revision,
        catchAllEnabled: Boolean(routing.catchAllMailboxId),
      });
      return { routing };
    },
  );
}
