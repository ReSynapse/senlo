import type { Context, Hono } from "hono";
import * as contracts from "../../core/contracts/mailbox-settings.ts";
import type { AppEnv } from "../env.ts";
import {
  listMailboxSettings,
  preferredMailbox,
  saveAutoReply,
  saveSignature,
} from "../mailbox-settings.ts";
import {
  rateLimit,
  requireMembership,
  requireSession,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

const actor = (c: Context<AppEnv>) => ({ userId: sessionUser(c).id, role: c.var.membership.role });

/** Signature and automatic reply per mailbox (ADRs 0231, 0232). Every member
 * reads them; the mailbox's own person, owners and admins save, and the write
 * rechecks that rule itself. */
export function mailboxSettingsRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership] as const;
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "mailbox-settings");
  handle(app, contracts.listMailboxSettings, ...guards, async (c) => {
    const mailboxes = await listMailboxSettings(
      c.var.db,
      c.var.membership.organizationId,
      actor(c),
    );
    return {
      mailboxes,
      preferredMailboxId: preferredMailbox(mailboxes, c.env.WORKSPACE_OWNER_EMAIL)?.mailboxId,
    };
  });
  handle(app, contracts.updateSignature, ...guards, limit, async (c, { params, body }) => {
    const settings = await saveSignature(
      c.var.db,
      c.var.membership.organizationId,
      params.id,
      actor(c),
      body,
    );
    c.var.event.set({ mailboxId: params.id, signatureSet: settings.signature.length > 0 });
    return { settings };
  });
  handle(app, contracts.updateAutoReply, ...guards, limit, async (c, { params, body }) => {
    const settings = await saveAutoReply(
      c.var.db,
      c.var.membership.organizationId,
      params.id,
      actor(c),
      body,
    );
    c.var.event.set({
      mailboxId: params.id,
      autoReplyEnabled: settings.autoReply.enabled,
      autoReplyRevision: settings.autoReply.revision,
    });
    return { settings };
  });
}
