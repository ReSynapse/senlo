import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { getWorkspaceAi, putWorkspaceAi } from "../../core/contracts/workspace-ai.ts";
import type { AppEnv } from "../env.ts";
import {
  requireAdmin,
  requireMembership,
  requireSession,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

const ADMIN = `(instr(','||m.role||',',',owner,')>0 OR instr(','||m.role||',',',admin,')>0)`;

/** Reads the switch together with the caller's current membership and role. */
async function read(c: Context<AppEnv>) {
  const organizationId = c.var.membership.organizationId;
  const row = await c.env.DB.prepare(
    `SELECT w.mail_ai, ${ADMIN} AS admin FROM member m
     LEFT JOIN workspace_ai_setting w ON w.organization_id=m.organization_id
     WHERE m.organization_id=? AND m.user_id=? LIMIT 1`,
  )
    .bind(organizationId, sessionUser(c).id)
    .first<{ mail_ai: number | null; admin: number }>();
  if (!row) throw new HTTPException(403, { message: "Choose a workspace you belong to." });
  return { organizationId, mailAi: row.mail_ai !== 0, canChange: row.admin === 1 };
}

// ADR 0176: every member sees whether mail reaches AI; owners/admins change it.
export function workspaceAiRoutes(app: Hono<AppEnv>) {
  handle(app, getWorkspaceAi, requireSession, requireMembership, (c) => read(c));
  handle(
    app,
    putWorkspaceAi,
    requireSession,
    requireMembership,
    requireAdmin,
    async (c, { body }) => {
      const organizationId = c.var.membership.organizationId,
        userId = sessionUser(c).id;
      // The reviewed workspace must still be the active one.
      if (body.organizationId !== organizationId)
        throw new HTTPException(409, {
          message: "Your workspace changed. Review the setting again.",
        });
      // The role is rechecked in the write, so a concurrent demotion cannot change it.
      await c.env.DB.prepare(
        `INSERT INTO workspace_ai_setting(organization_id,mail_ai,updated_by,updated_at)
         SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM member m
           WHERE m.organization_id=? AND m.user_id=? AND ${ADMIN})
         ON CONFLICT(organization_id) DO UPDATE SET
           mail_ai=excluded.mail_ai,updated_by=excluded.updated_by,updated_at=excluded.updated_at`,
      )
        .bind(organizationId, body.mailAi ? 1 : 0, userId, Date.now(), organizationId, userId)
        .run();
      const current = await read(c);
      if (!current.canChange)
        throw new HTTPException(403, { message: "Only owners and admins can do this." });
      if (current.mailAi !== body.mailAi)
        throw new HTTPException(409, { message: "The setting changed. Review it again." });
      c.var.event.set({ workspaceMailAi: body.mailAi });
      return current;
    },
  );
}
