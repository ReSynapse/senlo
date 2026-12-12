import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  getIntegrationLayout,
  putIntegrationLayout,
  savedIntegrationPreferencesSchema,
  MAX_LAYOUT_REVISION,
  type IntegrationLayout,
} from "../../core/contracts/integration-layout.ts";
import type { AppEnv } from "../env.ts";
import { requireMembership, requireSession, sessionUser } from "../middleware/session.ts";
import { handle } from "./handle.ts";

type Ctx = Context<AppEnv>;
// Caller IDs pin intent across account/workspace switches; session/membership remain authority.
function assertScope(c: Ctx, target: { organizationId: string; userId: string }) {
  if (
    target.organizationId !== c.var.membership.organizationId ||
    target.userId !== sessionUser(c).id
  )
    throw new HTTPException(404, { message: "Layout not found." });
}
/** The member join distinguishes no saved layout from revoked workspace access. */
async function readOwned(c: Ctx): Promise<IntegrationLayout | null> {
  const row = await c.env.DB.prepare(
    `SELECT l.revision,l.preferences FROM member m
     LEFT JOIN integration_layout l ON l.organization_id=m.organization_id AND l.user_id=m.user_id
     WHERE m.organization_id=? AND m.user_id=? LIMIT 1`,
  )
    .bind(c.var.membership.organizationId, sessionUser(c).id)
    .first<{ revision: number | null; preferences: string | null }>();
  if (!row) throw new HTTPException(403, { message: "Choose a workspace you belong to." });
  return row.revision === null
    ? null
    : {
        revision: row.revision,
        preferences: savedIntegrationPreferencesSchema.parse(JSON.parse(row.preferences!)),
      };
}
export function integrationLayoutRoutes(app: Hono<AppEnv>) {
  handle(app, getIntegrationLayout, requireSession, requireMembership, async (c, { query }) => {
    assertScope(c, query);
    return { layout: await readOwned(c) };
  });
  handle(
    app,
    putIntegrationLayout,
    requireSession,
    requireMembership,
    async (c, { query, body }) => {
      assertScope(c, query);
      const organizationId = c.var.membership.organizationId,
        userId = sessionUser(c).id,
        preferences = JSON.stringify(body.preferences),
        now = Date.now();
      const statement =
        body.revision === null
          ? c.env.DB.prepare(
              `INSERT INTO integration_layout(id,organization_id,user_id,revision,preferences,updated_at)
         SELECT ?,?,?,1,?,? WHERE EXISTS(SELECT 1 FROM member WHERE organization_id=? AND user_id=?)
         ON CONFLICT(organization_id,user_id) DO NOTHING`,
            ).bind(
              crypto.randomUUID(),
              organizationId,
              userId,
              preferences,
              now,
              organizationId,
              userId,
            )
          : c.env.DB.prepare(
              `UPDATE integration_layout SET revision=revision+1,preferences=?,updated_at=?
         WHERE organization_id=? AND user_id=? AND revision=? AND revision<?
         AND EXISTS(SELECT 1 FROM member WHERE organization_id=? AND user_id=?)`,
            ).bind(
              preferences,
              now,
              organizationId,
              userId,
              body.revision,
              MAX_LAYOUT_REVISION,
              organizationId,
              userId,
            );
      await statement.run();
      const layout = await readOwned(c);
      // Exact retries are safe even after a lost response. A newer/different layout never gets overwritten.
      if (
        !layout ||
        layout.revision !== (body.revision ?? 0) + 1 ||
        JSON.stringify(layout.preferences) !== preferences
      )
        throw new HTTPException(409, {
          message: "Your saved layout changed. Check it before saving again.",
        });
      c.var.event.set({ integrationLayoutSaved: true });
      return { layout };
    },
  );
}
