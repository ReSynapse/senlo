import { HTTPException } from "hono/http-exception";
import type { Hono, Context, MiddlewareHandler } from "hono";
import * as c from "../../core/contracts/notion-captured.ts";
import {
  capturedNotionMode,
  seedCapturedNotion,
  capturedNotionOutcome,
  capturedNotionAudit,
} from "../notion-captured.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  rateLimit,
  sessionUser,
} from "../middleware/session.ts";
import { assertNotionConnectionActor, type NotionActor } from "../notion-connection.ts";
import { assertLiveService } from "../recovery-mode.ts";
import { handle } from "./handle.ts";
import type { AppEnv } from "../env.ts";

function actor(context: Context<AppEnv>): NotionActor {
  return {
    organizationId: context.var.membership.organizationId,
    userId: sessionUser(context).id,
    sessionId: context.var.session!.session.id,
  };
}
export function notionCapturedRoutes(app: Hono<AppEnv>) {
  const enabled: MiddlewareHandler<AppEnv> = async (context, next) => {
    assertLiveService(context.env);
    if (!capturedNotionMode(context.env)) throw new HTTPException(404, { message: "Not found." });
    await next();
  };
  const limiter = rateLimit((env) => env.AUTH_RATE_LIMITER, "notion-captured");
  handle(
    app,
    c.seedCapturedNotion,
    enabled,
    requireSession,
    requireMembership,
    requireAdmin,
    limiter,
    async (context) => {
      const owner = actor(context);
      await assertNotionConnectionActor(context.env, owner);
      const ids = await seedCapturedNotion(context.env, owner);
      context.var.event.set({ notionFixture: "seed" });
      return {
        workspaceId: ids.workspace,
        taskDataSourceId: ids.tasks,
        projectDataSourceId: ids.projects,
      };
    },
  );
  handle(
    app,
    c.setCapturedNotionOutcome,
    enabled,
    requireSession,
    requireMembership,
    requireAdmin,
    limiter,
    async (context, { body }) => {
      await capturedNotionOutcome(context.env, actor(context), body.next);
      context.var.event.set({ notionFixture: "outcome" });
      return { recorded: true as const };
    },
  );
  handle(
    app,
    c.getCapturedNotionAudit,
    enabled,
    requireSession,
    requireMembership,
    requireAdmin,
    limiter,
    async (context) => capturedNotionAudit(context.env, actor(context)),
  );
}
