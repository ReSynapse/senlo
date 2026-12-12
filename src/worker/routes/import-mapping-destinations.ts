import type { Hono } from "hono";
import type { AppEnv } from "../env.ts";
import * as c from "../../core/contracts/import-mapping-destinations.ts";
import * as service from "../import-mapping-destinations.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  rateLimit,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

export function importMappingDestinationRoutes(app: Hono<AppEnv>) {
  const guards = [
    requireSession,
    requireMembership,
    requireAdmin,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-transfer"),
  ] as const;
  handle(app, c.listImportMappingDestinations, ...guards, (ctx, { query }) =>
    service.listImportMappingDestinations(
      ctx.env,
      ctx.var.membership.organizationId,
      query.after ?? null,
    ),
  );
  handle(app, c.getImportMappingDestination, ...guards, (ctx, { params }) =>
    service.getImportMappingDestination(ctx.env, ctx.var.membership.organizationId, params.id),
  );
}
