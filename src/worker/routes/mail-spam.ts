import type { Hono } from "hono";
import { listBlockedSenders, setMailSpam, unblockSender } from "../../core/contracts/mail-spam.ts";
import type { AppEnv } from "../env.ts";
import { listSenderBlocks, removeSenderBlock, setSpamVerdict } from "../mail-spam.ts";
import {
  rateLimit,
  requireMembership,
  requireSession,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

export function mailSpamRoutes(app: Hono<AppEnv>) {
  handle(
    app,
    setMailSpam,
    requireSession,
    requireMembership,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-write"),
    async (c, { params, body }) => {
      const { message, senderRule } = await setSpamVerdict(
        c.env,
        c.var.membership.organizationId,
        sessionUser(c).id,
        params.id,
        body,
      );
      c.var.event.set({
        mailId: message.id,
        spamVerdict: message.spamVerdict,
        ...(senderRule ? { spamSenderRule: senderRule } : {}),
      });
      return { message, senderRule };
    },
  );
  // Any member may block a sender with Mark as spam, so any member may see and lift blocks.
  // Addresses never reach logs; only the block's ID does.
  handle(app, listBlockedSenders, requireSession, requireMembership, async (c) => ({
    senders: await listSenderBlocks(c.var.db, c.var.membership.organizationId),
  }));
  handle(
    app,
    unblockSender,
    requireSession,
    requireMembership,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-write"),
    async (c, { params }) => {
      await removeSenderBlock(c.env, c.var.membership.organizationId, params.id);
      c.var.event.set({ senderBlockId: params.id });
      return { removed: true as const };
    },
  );
}
