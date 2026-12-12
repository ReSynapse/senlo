import { DAY_MS, SERVICE_POLICY } from "../core/contracts/service-policy.ts";
import type { AppBindings } from "./env.ts";
import { deleteOne, eligibleSql, retentionExpiry } from "./mail-deletion.ts";
import { draftErasureBudget } from "./agent-draft-retention.ts";
import { assertLiveService } from "./recovery-mode.ts";

/** Deletes Trash and Spam messages past their retention age (ADR 0142).
 * Each deletion is the same guarded batch as Delete forever, re-checking the
 * folder and its age, so a message restored meanwhile is kept. Messages still
 * sending, forwarding or with an unsent reply draft wait like Empty trash. */
export async function purgeExpiredMail(env: AppBindings, now = Date.now(), limit = 25) {
  assertLiveService(env);
  const trashBefore = now - SERVICE_POLICY.trashRetentionDays * DAY_MS,
    spamBefore = now - SERVICE_POLICY.spamRetentionDays * DAY_MS,
    expiry = retentionExpiry(trashBefore, spamBefore);
  const page = await env.DB.prepare(
    `SELECT t.id,t.organization_id FROM mail t
    WHERE t.folder IN ('trash','spam') AND t.folder_changed_at<=?
      AND ${eligibleSql("t.id", "t.organization_id", expiry)}
    ORDER BY t.folder_changed_at,t.id LIMIT ?`,
  )
    .bind(Math.floor(Math.max(trashBefore, spamBefore)), limit)
    .all<{ id: string; organization_id: string }>();
  let deleted = 0,
    progress = false,
    remaining = page.results.length;
  const budget = draftErasureBudget();
  for (const row of page.results) {
    if (budget.rows <= 0 || budget.bytes <= 0) break;
    const result = await deleteOne(env, row.organization_id, row.id, expiry, budget);
    remaining--;
    if (result.deleted) deleted++;
    progress ||= result.more;
  }
  return { deleted, more: progress || remaining > 0 || page.results.length === limit };
}
