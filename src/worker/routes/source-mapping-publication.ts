import type { Hono } from "hono";
import type { AppEnv } from "../env.ts";
import * as c from "../../core/contracts/source-mapping-publication.ts";
import * as service from "../source-mapping-publication.ts";
import * as abandonment from "../source-mapping-publication-abandonment.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  rateLimit,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";
export function sourceMappingPublicationRoutes(app: Hono<AppEnv>) {
  const guards = [
    requireSession,
    requireMembership,
    requireAdmin,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-transfer"),
  ] as const;
  handle(app, c.readSourceMappingPublicationHead, ...guards, async (ctx, { params }) => ({
    head: await service.readSourceMappingPublicationHead(
      ctx.env,
      ctx.var.membership.organizationId,
      params.sourceJournalId,
    ),
  }));
  handle(app, c.readSourceMappingPublication, ...guards, async (ctx, { params }) => ({
    publication: await service.readSourceMappingPublication(
      ctx.env,
      ctx.var.membership.organizationId,
      params.publicationId,
    ),
  }));
  handle(app, c.readSourceMappingPublicationAbandonment, ...guards, async (ctx, { params }) => ({
    abandonment: await abandonment.readSourceMappingPublicationAbandonment(
      ctx.env,
      ctx.var.membership.organizationId,
      params.publicationId,
    ),
  }));
  handle(app, c.abandonSourceMappingPublication, ...guards, async (ctx, { params, body }) => {
    const result = await abandonment.abandonSourceMappingPublication(
      ctx.env,
      ctx.var.membership.organizationId,
      params.publicationId,
      body,
    );
    ctx.var.event.set({
      sourcePublicationId: params.publicationId,
      sourcePublicationAbandonment: result.outcome,
    });
    return { abandonment: result };
  });
  handle(app, c.admitSourceMappingPublication, ...guards, async (ctx, { body }) => {
    const publication = await service.admitSourceMappingPublication(
      ctx.env,
      ctx.var.membership.organizationId,
      body,
    );
    ctx.var.event.set({
      sourcePublicationId: publication.publicationId,
      sourcePublicationCurrent: publication.current,
    });
    return { publication };
  });
}
