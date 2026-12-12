import type { Hono } from "hono";
import type { AppEnv } from "../env.ts";
import * as c from "../../core/contracts/import-mapping-review.ts";
import * as service from "../import-mapping-review.ts";
import * as verificationContracts from "../../core/contracts/import-mapping-verification.ts";
import * as verificationService from "../import-mapping-verification.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  rateLimit,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

export function importMappingReviewRoutes(app: Hono<AppEnv>) {
  const guards = [
    requireSession,
    requireMembership,
    requireAdmin,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-transfer"),
  ] as const;
  handle(
    app,
    verificationContracts.readImportMappingVerification,
    ...guards,
    async (ctx, { params }) => ({
      verification: await verificationService.readMappingVerification(
        ctx.env,
        ctx.var.membership.organizationId,
        params.reviewId,
      ),
    }),
  );
  handle(
    app,
    verificationContracts.stepImportMappingVerification,
    ...guards,
    async (ctx, { params, body }) => {
      const verification = await verificationService.stepMappingVerification(
        ctx.env,
        ctx.var.membership.organizationId,
        params.reviewId,
        body,
        { signal: ctx.req.raw.signal },
      );
      ctx.var.event.set({
        mappingReviewId: params.reviewId,
        mappingVerificationState: verification.state,
      });
      return { verification };
    },
  );
  handle(app, c.createImportMappingReview, ...guards, async (ctx, { params, body }) => ({
    review: await service.beginMappingReview(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      body.id,
      body.root,
    ),
  }));
  handle(app, c.readImportMappingReview, ...guards, async (ctx, { params }) => ({
    review: await service.readMappingReview(
      ctx.env,
      ctx.var.membership.organizationId,
      params.reviewId,
    ),
  }));
  handle(app, c.putImportMappingPage, ...guards, async (ctx, { params, body }) => {
    const review = await service.putMappingPage(
      ctx.env,
      ctx.var.membership.organizationId,
      params.reviewId,
      params.stream,
      params.index,
      body.bytes,
    );
    ctx.var.event.set({ mappingReviewId: params.reviewId, mappingPageRetained: true });
    return { review };
  });
  handle(app, c.readImportMappingPage, ...guards, (ctx, { params }) =>
    service.readMappingPage(
      ctx.env,
      ctx.var.membership.organizationId,
      params.reviewId,
      params.stream,
      params.index,
    ),
  );
  handle(app, c.retireImportMappingReview, ...guards, async (ctx, { params, body }) => ({
    review: await service.retireMappingReview(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.reviewId,
      body.root,
    ),
  }));
}
