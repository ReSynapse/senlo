import type { Hono } from "hono";
import { and, eq, gt, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../env.ts";
import {
  oauthClient,
  oauthConsent,
  oauthAccessToken,
  oauthRefreshToken,
  member,
  session,
} from "../db/schema/index.ts";
import {
  requireMembership,
  requireSession,
  sessionUser,
  rateLimit,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";
import {
  stageAgentDraft,
  reviseAgentDraft,
  getAgentDraftOperation,
  listAgentDrafts,
  listGrants,
  revokeGrant,
} from "../../core/contracts/agents.ts";
import { consentScopes } from "../oauth-scopes.ts";
import { stageDraftOperation, findAgentDraftOperation } from "../agent-drafts.ts";
import { assertSecurityDispatch } from "../account-security-guard.ts";
export function agentRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership] as const;
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-write");
  handle(app, listAgentDrafts, ...guards, async (c, { query }) => {
    const userId = sessionUser(c).id,
      organizationId = c.var.membership.organizationId,
      sessionId = c.var.session!.session.id;
    const [time, cursorId] = query.cursor?.split(":") ?? [];
    // Rank the owner's journal once before pagination. Deleted, sent and trashed
    // messages cannot become reviewable again merely because a receipt survives.
    const rows = await c.var.db.all<{
      id: string;
      subject: string;
      kind: "create" | "edit";
      via: "browser" | "connection";
      preparedAt: number;
      operationId: string;
      changed: number;
      sendNeedsReview: number;
    }>(sql`WITH latest AS (
      SELECT mail_id, id, kind, client_key, applied_revision, created_at,
        row_number() OVER (PARTITION BY mail_id ORDER BY applied_revision DESC, created_at DESC, id DESC) AS rank
      FROM agent_draft_operation
      WHERE user_id = ${userId} AND organization_id = ${organizationId}
    ) SELECT m.id, substr(m.subject, 1, 400) AS subject, latest.kind,
      CASE WHEN latest.client_key = 'webmcp' THEN 'browser' ELSE 'connection' END AS via,
      latest.created_at AS preparedAt, latest.id AS operationId,
      m.send_revision != latest.applied_revision AS changed,
      m.delivery_state != 'idle' AS sendNeedsReview
    FROM latest JOIN mail m ON m.id = latest.mail_id AND m.organization_id = ${organizationId}
    WHERE latest.rank = 1 AND m.folder = 'drafts'
      ${time && cursorId ? sql`AND (latest.created_at < ${Number(time)} OR (latest.created_at = ${Number(time)} AND latest.id < ${cursorId}))` : sql``}
    ORDER BY latest.created_at DESC, latest.id DESC LIMIT 31`);
    await assertSecurityDispatch(c);
    const [current] = await c.var.db
      .select({ id: member.id })
      .from(member)
      .innerJoin(session, and(eq(session.userId, member.userId), eq(session.id, sessionId)))
      .where(
        and(
          eq(member.userId, userId),
          eq(member.organizationId, organizationId),
          eq(session.activeOrganizationId, organizationId),
          gt(session.expiresAt, new Date()),
        ),
      )
      .limit(1);
    if (!current)
      throw new HTTPException(404, {
        message: "Draft review is unavailable. Refresh your workspace.",
      });
    const page = rows.slice(0, 30),
      last = page.at(-1);
    c.var.event.set({ agentDraftCount: page.length });
    return {
      drafts: page.map(({ operationId: _operationId, changed, sendNeedsReview, ...row }) => ({
        ...row,
        subject: row.subject.slice(0, 400),
        changed: Boolean(changed),
        sendNeedsReview: Boolean(sendNeedsReview),
      })),
      nextCursor: rows.length > 30 && last ? `${last.preparedAt}:${last.operationId}` : null,
    };
  });
  handle(app, stageAgentDraft, ...guards, limit, async (c, { body }) => ({
    operation: await stageDraftOperation(
      c,
      { kind: "webmcp" },
      c.var.membership.organizationId,
      "create",
      body,
    ),
  }));
  handle(app, reviseAgentDraft, ...guards, limit, async (c, { params, body }) => ({
    operation: await stageDraftOperation(
      c,
      { kind: "webmcp" },
      c.var.membership.organizationId,
      "edit",
      { ...body, id: params.id },
    ),
  }));
  handle(app, getAgentDraftOperation, ...guards, async (c, { params }) => ({
    operation: await findAgentDraftOperation(
      c,
      { kind: "webmcp" },
      c.var.membership.organizationId,
      params.requestId,
    ),
  }));
  handle(app, listGrants, requireSession, async (c) => ({
    grants: (
      await c.var.db
        .select({ id: oauthConsent.id, clientName: oauthClient.name, scopes: oauthConsent.scopes })
        .from(oauthConsent)
        .innerJoin(oauthClient, eq(oauthConsent.clientId, oauthClient.clientId))
        .where(eq(oauthConsent.userId, sessionUser(c).id))
    ).map((r) => ({
      ...r,
      clientName: r.clientName || "MCP client",
      scopes: consentScopes(r.scopes),
    })),
  }));
  handle(app, revokeGrant, requireSession, async (c, { params }) => {
    const userId = sessionUser(c).id;
    const [grant] = await c.var.db
      .select()
      .from(oauthConsent)
      .where(and(eq(oauthConsent.id, params.id), eq(oauthConsent.userId, userId)))
      .limit(1);
    if (!grant) throw new HTTPException(404, { message: "Connection not found." });
    await c.var.db.batch([
      c.var.db.delete(oauthConsent).where(eq(oauthConsent.id, grant.id)),
      c.var.db
        .delete(oauthAccessToken)
        .where(
          and(eq(oauthAccessToken.userId, userId), eq(oauthAccessToken.clientId, grant.clientId)),
        ),
      c.var.db
        .delete(oauthRefreshToken)
        .where(
          and(eq(oauthRefreshToken.userId, userId), eq(oauthRefreshToken.clientId, grant.clientId)),
        ),
    ]);
    return { revoked: true as const };
  });
}
