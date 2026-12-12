import { z } from "zod";
import { HTTPException } from "hono/http-exception";
import type { Context, Hono } from "hono";
import * as c from "../../core/contracts/notion.ts";
import { notionOAuthNonce, notionAuthorizationCode } from "../../core/contracts/notion-types.ts";
import {
  assertNotionConnectionActor,
  assertNotionTaskActor,
  beginNotionAuthorization,
  completeNotionAuthorization,
  disconnectNotion,
  notionAuthorizationReceipt,
  notionCallbackContext,
  notionConnectionSettings,
  type NotionActor,
} from "../notion-connection.ts";
import {
  notionConfigured,
  notionConnectionPorts,
  type NotionConnectionFactory,
} from "../notion-ports.ts";
import { assertLiveService } from "../recovery-mode.ts";
import { inspectNotionDestination, saveNotionDestination } from "../notion-mapping.ts";
import { findNotionMapping } from "../notion-mapping.ts";
import { createDb } from "../db/client.ts";
import { ownedMail } from "../mail-service.ts";
import {
  findTaskAttempt,
  mailTaskReceipt,
  taskMissing,
  taskReceipt,
} from "../notion-task-journal.ts";
import { createNotionTask, reconcileNotionTask, retryNotionTask } from "../notion-task-service.ts";
import { notionTaskChoices } from "../notion-task-choices.ts";
import { notionRead } from "../notion-access.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  rateLimit,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";
import type { AppBindings, AppEnv } from "../env.ts";
import { notionAppOrigin } from "../notion-urls.ts";

function actor(context: Context<AppEnv>): NotionActor {
  const current = context.var.session;
  if (!current) throw new HTTPException(401, { message: "Sign in to continue." });
  return {
    organizationId: context.var.membership.organizationId,
    userId: sessionUser(context).id,
    sessionId: current.session.id,
  };
}
function nativeReturnUri(env: AppBindings) {
  const scheme = env.MOBILE_APP_SCHEME ?? "";
  if (
    !/^[a-z][a-z0-9+.-]{2,31}$/.test(scheme) ||
    ["http", "https", "javascript", "data", "file", "about", "intent"].includes(scheme)
  )
    throw new HTTPException(503, { message: "Mobile connection return is unavailable." });
  return new URL(`${scheme}://notion/callback`);
}
const callback = z
  .object({
    state: notionOAuthNonce,
    code: notionAuthorizationCode.optional(),
    error: z.string().min(1).max(64).optional(),
  })
  .refine((value) => Boolean(value.code) !== Boolean(value.error));

export function notionRoutes(app: Hono<AppEnv>, factory?: NotionConnectionFactory) {
  const limiter = rateLimit((env) => env.AUTH_RATE_LIMITER, "notion");
  handle(
    app,
    c.searchNotionDataSources,
    requireSession,
    requireMembership,
    requireAdmin,
    limiter,
    async (context, { query }) => {
      const owner = actor(context);
      await assertNotionConnectionActor(context.env, owner);
      const ports = notionConnectionPorts(context.env, factory, new URL(context.req.url).origin);
      return (
        await notionRead(
          context.env,
          owner,
          ports,
          (provider, token) => {
            if (!provider.dataSources)
              throw new HTTPException(503, {
                message:
                  "Database discovery is unavailable. Enter a shared data source ID instead.",
              });
            return provider.dataSources(token, query.q, query.cursor);
          },
          { admin: true },
        )
      ).result;
    },
  );
  handle(
    app,
    c.getMailNotionTask,
    requireSession,
    requireMembership,
    async (context, { params, query }) => ({
      receipt: await mailTaskReceipt(context.env, actor(context), params.id, query.dataSourceId),
    }),
  );
  handle(
    app,
    c.getNotionTaskAttempt,
    requireSession,
    requireMembership,
    async (context, { params }) => ({
      receipt: await taskReceipt(context.env, actor(context), params.id),
    }),
  );
  handle(
    app,
    c.createMailNotionTask,
    requireSession,
    requireMembership,
    limiter,
    async (context, { params, body }) => {
      const owner = actor(context);
      await assertNotionTaskActor(context.env, owner);
      await ownedMail(createDb(context.env.DB), owner.organizationId, params.id);
      const receipt = await createNotionTask(
        context.env,
        owner,
        params.id,
        body,
        notionConnectionPorts(context.env, factory, new URL(context.req.url).origin),
        new URL(context.req.url).origin,
      );
      context.var.event.set({ notionAction: "create_task", notionOutcome: receipt.attempt.state });
      return { receipt };
    },
  );
  handle(
    app,
    c.retryNotionTaskAttempt,
    requireSession,
    requireMembership,
    limiter,
    async (context, { params, body }) => {
      const owner = actor(context);
      await assertNotionTaskActor(context.env, owner);
      if (!(await findTaskAttempt(createDb(context.env.DB), owner.organizationId, params.id)))
        throw taskMissing();
      const receipt = await retryNotionTask(
        context.env,
        owner,
        params.id,
        body,
        notionConnectionPorts(context.env, factory, new URL(context.req.url).origin),
        new URL(context.req.url).origin,
      );
      context.var.event.set({ notionAction: "retry_task", notionOutcome: receipt.attempt.state });
      return { receipt };
    },
  );
  handle(
    app,
    c.reconcileNotionTaskAttempt,
    requireSession,
    requireMembership,
    limiter,
    async (context, { params, body }) => {
      const owner = actor(context);
      await assertNotionTaskActor(context.env, owner);
      if (!(await findTaskAttempt(createDb(context.env.DB), owner.organizationId, params.id)))
        throw taskMissing();
      const receipt = await reconcileNotionTask(
        context.env,
        owner,
        params.id,
        body.revision,
        notionConnectionPorts(context.env, factory, new URL(context.req.url).origin),
      );
      context.var.event.set({
        notionAction: "reconcile_task",
        notionOutcome: receipt.attempt.state,
      });
      return { receipt };
    },
  );
  handle(
    app,
    c.getNotionTaskOptions,
    requireSession,
    requireMembership,
    limiter,
    async (context, { query }) => {
      const owner = actor(context);
      await assertNotionTaskActor(context.env, owner);
      const mapping = await findNotionMapping(context.env, owner.organizationId);
      if (!mapping || mapping.id !== query.mappingId) throw taskMissing();
      const selected =
        query.kind === "projects" ? mapping.fields.project : mapping.fields.assignees;
      return notionTaskChoices(
        context.env,
        owner,
        query,
        selected
          ? notionConnectionPorts(context.env, factory, new URL(context.req.url).origin)
          : undefined,
      );
    },
  );
  handle(
    app,
    c.inspectNotionDataSource,
    requireSession,
    requireMembership,
    requireAdmin,
    limiter,
    async (context, { params }) => {
      const owner = actor(context);
      await assertNotionConnectionActor(context.env, owner);
      return inspectNotionDestination(
        context.env,
        owner,
        notionConnectionPorts(context.env, factory, new URL(context.req.url).origin),
        params.id,
      );
    },
  );
  handle(
    app,
    c.saveNotionMapping,
    requireSession,
    requireMembership,
    requireAdmin,
    limiter,
    async (context, { body }) => {
      const owner = actor(context);
      await assertNotionConnectionActor(context.env, owner);
      const ports = body.enabled
        ? notionConnectionPorts(context.env, factory, new URL(context.req.url).origin)
        : undefined;
      const mapping = await saveNotionDestination(context.env, owner, body, ports);
      context.var.event.set({ notionAction: "mapping", notionEnabled: mapping.enabled });
      return { mapping };
    },
  );
  handle(app, c.getNotionSettings, requireSession, requireMembership, async (context) => {
    const settings = await notionConnectionSettings(
      context.env,
      actor(context),
      notionConfigured(context.env, factory),
    );
    return {
      ...settings,
      mode:
        context.env.APP_ENV === "development" && context.env.NOTION_PROVIDER_MODE === "captured"
          ? ("captured" as const)
          : ("notion" as const),
    };
  });
  handle(
    app,
    c.beginNotionConnection,
    requireSession,
    requireMembership,
    requireAdmin,
    limiter,
    async (context, { body }) => {
      const owner = actor(context);
      await assertNotionConnectionActor(context.env, owner);
      if (body.channel === "native") nativeReturnUri(context.env);
      const ports = notionConnectionPorts(context.env, factory, new URL(context.req.url).origin);
      const result = await beginNotionAuthorization(context.env, owner, body, ports);
      context.var.event.set({ notionAction: "authorize" });
      return result;
    },
  );
  handle(
    app,
    c.completeNotionConnection,
    requireSession,
    requireMembership,
    requireAdmin,
    limiter,
    async (context, { body }) => {
      const owner = actor(context);
      await assertNotionConnectionActor(context.env, owner);
      const ports = notionConnectionPorts(context.env, factory, new URL(context.req.url).origin);
      const authorization = await completeNotionAuthorization(context.env, owner, body, ports);
      context.var.event.set({ notionAction: "complete", notionOutcome: authorization.state });
      return { authorization };
    },
  );
  handle(
    app,
    c.getNotionConnectionAttempt,
    requireSession,
    requireMembership,
    requireAdmin,
    async (context, { params }) => {
      return {
        authorization: await notionAuthorizationReceipt(context.env, actor(context), params.id),
      };
    },
  );
  handle(
    app,
    c.disconnectNotionConnection,
    requireSession,
    requireMembership,
    requireAdmin,
    limiter,
    async (context, { body }) => {
      const connection = await disconnectNotion(context.env, actor(context), body);
      context.var.event.set({ notionAction: "disconnect" });
      return { connection };
    },
  );
  // Public because the Notion consent browser may not share the native app's
  // session cookie. Nonce proof/current stored authority permits routing only;
  // the initiating authenticated session must POST the actual completion.
  app.get("/api/notion/callback", limiter, async (context) => {
    context.header("Referrer-Policy", "no-referrer");
    if (context.req.url.length > 8192)
      throw new HTTPException(400, {
        message: "Notion callback is invalid. Restart the connection.",
      });
    const parsed = callback.safeParse(context.req.query());
    if (!parsed.success)
      throw new HTTPException(400, {
        message: "Notion callback is invalid. Restart the connection.",
      });
    const { id, channel } = await notionCallbackContext(context.env, parsed.data.state);
    let target: URL;
    if (channel === "native") target = nativeReturnUri(context.env);
    else
      target = new URL(
        "/app/notion",
        notionAppOrigin(context.env, new URL(context.req.url).origin),
      );
    // Fragments stay out of server request URLs/referrers on the return hop.
    target.hash = new URLSearchParams({
      id,
      state: parsed.data.state,
      ...(parsed.data.code
        ? { code: parsed.data.code }
        : {
            error:
              parsed.data.error === "access_denied" ? "access_denied" : "authorization_unavailable",
          }),
    }).toString();
    assertLiveService(context.env);
    return context.redirect(target.href, 303);
  });
}
