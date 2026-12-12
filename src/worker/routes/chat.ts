import type { Hono } from "hono";
import * as contracts from "../../core/contracts/chat.ts";
import { chatBudget, chatProvider, searchChatMail, sendChat, summarizeChatMail } from "../chat.ts";
import { mailAiEnabled } from "../mail-ai.ts";
import type { AppEnv } from "../env.ts";
import {
  rateLimit,
  requireMembership,
  requireSession,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

/** AI chat (docs/ai-chat.md). Membership is checked on every request, so a
 * member removed mid-chat can neither attach nor re-send workspace mail. */
export function chatRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership] as const;
  const caller = (c: Parameters<Parameters<typeof handle>[2]>[0]) => ({
    orgId: c.var.membership.organizationId,
    userId: sessionUser(c).id,
  });
  handle(app, contracts.getChat, ...guards, async (c) => {
    const provider = chatProvider(c.env);
    return {
      enabled: provider !== null,
      provider: provider?.provider ?? "",
      model: provider?.model ?? "",
      modelName: provider?.modelName ?? "",
      retention: provider?.retention ?? "",
      mailAi: await mailAiEnabled(c.env.DB, c.var.membership.organizationId),
      budget: await chatBudget(c.env, caller(c)),
    };
  });
  // The error class only: provider errors can echo the prompt.
  const failed = (c: Parameters<Parameters<typeof handle>[2]>[0]) => (error: unknown) =>
    c.var.log.warn("chat.provider_failed", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "chat");
  handle(app, contracts.sendChat, ...guards, limit, async (c, { body }) => {
    c.header("Cache-Control", "private, no-store");
    const { usage, ...result } = await sendChat(c.env, c.var.db, caller(c), body, failed(c));
    c.var.event.set({
      chatMails: body.mailIds.length,
      chatInputTokens: usage.inputTokens,
      chatOutputTokens: usage.outputTokens,
    });
    return result;
  });
  handle(app, contracts.summarizeChatMail, ...guards, limit, async (c, { body }) => {
    c.header("Cache-Control", "private, no-store");
    const { usage, ...result } = await summarizeChatMail(
      c.env,
      c.var.db,
      caller(c),
      body,
      failed(c),
    );
    c.var.event.set({
      chatTask: "summary",
      chatMails: body.mailIds.length,
      chatInputTokens: usage.inputTokens,
      chatOutputTokens: usage.outputTokens,
    });
    return result;
  });
  handle(app, contracts.searchChatMail, ...guards, limit, async (c, { body }) => {
    c.header("Cache-Control", "private, no-store");
    const { usage, ...result } = await searchChatMail(c.env, c.var.db, caller(c), body, failed(c));
    c.var.event.set({
      chatTask: "search",
      chatSearches: result.searches.length,
      chatFound: result.messages.length,
      chatInputTokens: usage.inputTokens,
      chatOutputTokens: usage.outputTokens,
    });
    return result;
  });
}
