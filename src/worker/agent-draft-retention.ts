import type { AppBindings } from "./env.ts";

export const EXPIRED_DRAFT_INTENT = "expired-v1:";
export const DRAFT_ERASURE_ROWS = 50;
export const DRAFT_ERASURE_BYTES = 1024 * 1024;
export interface DraftErasureBudget {
  rows: number;
  bytes: number;
}
export const draftErasureBudget = (rows = DRAFT_ERASURE_ROWS): DraftErasureBudget => ({
  rows,
  bytes: DRAFT_ERASURE_BYTES,
});

/** Content-free equality fence. Preserve the established keyed digest exactly. */
export async function expiredDraftIntent(secret: string, operationId: string, intent: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`senlo-agent-draft-intent-v1\0${operationId}\0${intent}`),
  );
  return (
    EXPIRED_DRAFT_INTENT +
    Array.from(new Uint8Array(mac), (value) => value.toString(16).padStart(2, "0")).join("")
  );
}

/** `where` and `rank` are application-owned SQL; all actor/resource values are
 * bound, `rank`'s first. Rows are taken in `rank` order (ties by id), so one
 * page can serve several messages in turn. Bound the prefix before materializing plaintext, including
 * across Empty trash. */
export async function retainedDraftIntentPage(
  db: AppBindings["DB"],
  where: string,
  params: unknown[],
  budget: DraftErasureBudget,
  rank?: string,
) {
  if (budget.rows <= 0 || budget.bytes <= 0) return [];
  const order = rank ? "rank,id" : "id";
  const result = await db
    .prepare(
      `WITH candidates AS (
    SELECT id,mail_id,length(CAST(intent AS BLOB)) AS bytes${rank ? `,${rank} AS rank` : ""} FROM agent_draft_operation
    WHERE intent NOT LIKE 'expired-v1:%' AND (${where}) ORDER BY ${order} LIMIT ?
  ), sized AS (
    SELECT id,mail_id,bytes${rank ? ",rank" : ""},sum(bytes) OVER (ORDER BY ${order} ROWS UNBOUNDED PRECEDING) AS total_bytes FROM candidates
  ) SELECT s.id,s.mail_id,o.intent,s.bytes FROM sized s JOIN agent_draft_operation o ON o.id=s.id
    WHERE s.total_bytes<=? ORDER BY ${rank ? "s.rank,s.id" : "s.id"}`,
    )
    .bind(...params, budget.rows, budget.bytes)
    .all<{ id: string; mail_id: string | null; intent: string; bytes: number }>();
  budget.rows -= result.results.length;
  budget.bytes -= result.results.reduce((sum, row) => sum + row.bytes, 0);
  return result.results;
}
