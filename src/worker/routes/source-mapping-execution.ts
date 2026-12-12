import type { Hono } from "hono";
import type { AppEnv } from "../env.ts";
import * as c from "../../core/contracts/source-mapping-execution.ts";
import * as service from "../source-mapping-execution.ts";
import * as publication from "../mail-source-publication.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  rateLimit,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";
export function sourceMappingExecutionRoutes(app: Hono<AppEnv>) {
  const guards = [
    requireSession,
    requireMembership,
    requireAdmin,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-transfer"),
  ] as const;
  handle(app, c.readSourceMappingExecution, ...guards, async (ctx, { params }) => ({
    preparation: await service.readSourceMappingExecution(
      ctx.env,
      ctx.var.membership.organizationId,
      params.publicationId,
      params.sourceItemId,
    ),
  }));
  handle(app, c.stepSourceMappingExecution, ...guards, async (ctx, { params, body }) => {
    const preparation = await service.stepSourceMappingExecution(
      ctx.env,
      ctx.var.membership.organizationId,
      params.publicationId,
      params.sourceItemId,
      body,
    );
    ctx.var.event.set({
      sourcePublicationId: params.publicationId,
      sourcePreparationPhase: preparation.phase,
      sourcePreparationRevision: preparation.revision,
    });
    return { preparation };
  });
  handle(app, c.registerMappedSourcePublication, ...guards, async (ctx, { params, body }) => ({
    entry: await publication.registerMappedSourcePublication(
      ctx.env,
      ctx.var.membership.organizationId,
      params.publicationId,
      params.sourceItemId,
      body,
    ),
  }));
  handle(app, c.verifyMappedSourcePublicationMetadata, ...guards, async (ctx, { params }) => ({
    entry: await publication.verifyMappedSourcePublicationMetadata(
      ctx.env,
      ctx.var.membership.organizationId,
      params.publicationId,
      params.entryId,
    ),
  }));
  handle(app, c.verifyMappedSourcePublicationSnapshot, ...guards, async (ctx, { params }) => ({
    entry: await publication.verifyMappedSourcePublicationSnapshot(
      ctx.env,
      ctx.var.membership.organizationId,
      params.publicationId,
      params.entryId,
    ),
  }));
  handle(app, c.readMappedSourcePublication, ...guards, (ctx, { params, query }) =>
    publication.readMappedSourcePublication(
      ctx.env,
      ctx.var.membership.organizationId,
      params.publicationId,
      query.after,
    ),
  );
  handle(app, c.completeMappedSourcePublication, ...guards, async (ctx, { params }) => {
    const result = await publication.completeMappedSourcePublication(
      ctx.env,
      ctx.var.membership.organizationId,
      params.publicationId,
    );
    ctx.var.event.set({
      sourcePublicationId: params.publicationId,
      sourcePublicationState: result.publication.state,
      processedSourceItems: result.publication.processedSourceItems,
    });
    return result;
  });
}
