import { sql, type SQL } from "drizzle-orm";

/**
 * Workspace switch for sending mail content to Workers AI (ADR 0176). A missing
 * `workspace_ai_setting` row means on. Every AI path checks it before content
 * leaves the Worker: `classifyMessage`, extraction admission and each
 * extraction claim. Turning it off never deletes stored results.
 */
export function mailAiAllowed(organizationId: string): SQL {
  return sql`NOT EXISTS (SELECT 1 FROM workspace_ai_setting w
    WHERE w.organization_id=${organizationId} AND w.mail_ai=0)`;
}

export async function mailAiEnabled(db: D1Database, organizationId: string) {
  const row = await db
    .prepare("SELECT mail_ai FROM workspace_ai_setting WHERE organization_id=?")
    .bind(organizationId)
    .first<{ mail_ai: number }>();
  return row?.mail_ai !== 0;
}

export const MAIL_AI_OFF_MESSAGE =
  "AI processing is off for this workspace. An owner or admin can turn it on in Team.";
