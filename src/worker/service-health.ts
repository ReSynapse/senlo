import type { AppBindings } from "./env.ts";
import type { Logger } from "./observability/log.ts";

/** Hourly self-check cron (ADR 0168); must match `cloudflare.config.ts`. */
export const HEALTH_CRON = "7 * * * *";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const GB = 1024 ** 3;

/** Thresholds for owner attention. Each breach logs one `error`, which Workers
 * Issues groups per signal and the Notification policy emails (ADR 0168). */
export const HEALTH_THRESHOLDS = Object.freeze({
  /** Forward work still due an hour after its attempt time. */
  forwardOverdueMs: HOUR,
  /** Endpoint calls still due, or past their lease, an hour later (ADR 0251). */
  automationOverdueMs: HOUR,
  /** Held copies wait for a person; a day means nobody looked. */
  heldCopyMs: DAY,
  /** Extraction/classification still due an hour after its attempt time. */
  extractionOverdueMs: HOUR,
  /** A `sending` attempt an hour past its lease missed the expiry sweep. */
  sendLeaseOverdueMs: HOUR,
  /** Delayed purge: 31 days plus a day of sweep slack (ADR 0157). */
  purgeOverdueMs: 32 * DAY,
  /** Provider failures in the last hour before AI counts as unavailable. */
  aiFailuresPerHour: 5,
  /** Rows waiting on a workspace's extraction budget before it counts as exhausted. */
  aiBudgetWaiting: 20,
  /** Warn well before ADR 0152's 5 GB revisit point and D1's 10 GB limit. */
  databaseWarnBytes: 4 * GB,
  databaseRevisitBytes: 5 * GB,
});

export interface HealthReport {
  forwardOverdue: number;
  automationOverdue: number;
  heldCopiesOld: number;
  extractionOverdue: number;
  sendingOverdue: number;
  sendUnknownNew: number;
  purgeOverdue: number;
  aiProviderFailures: number;
  aiBudgetWaiting: number;
  databaseBytes: number | null;
  journalBucket: "ok" | "missing" | "failed";
}

/** One read-only D1 batch plus one bounded bucket listing. Counts only:
 * no IDs, addresses or content leave the database. */
export async function checkServiceHealth(
  env: Pick<AppBindings, "DB" | "ERASURE_JOURNAL">,
  now = Date.now(),
): Promise<HealthReport> {
  const t = HEALTH_THRESHOLDS;
  const count = (sql: string, ...params: number[]) =>
    env.DB.prepare(`SELECT count(*) AS n FROM ${sql}`).bind(...params);
  const results = await env.DB.batch<{ n: number }>([
    count(
      "forward_delivery WHERE state IN ('classifying','pending','processing','retry') AND next_attempt_at<?",
      now - t.forwardOverdueMs,
    ),
    count("forward_delivery WHERE state='held' AND created_at<?", now - t.heldCopyMs),
    count(
      "mail_extraction WHERE state IN ('pending','processing') AND next_attempt_at<?",
      now - t.extractionOverdueMs,
    ),
    count("mail_send_attempt WHERE state='sending' AND lease_until<?", now - t.sendLeaseOverdueMs),
    // New unknown sends in the last day: each needs a person to review it.
    count(
      "mail_send_attempt WHERE state='unknown' AND reviewed_at IS NULL AND updated_at>=?",
      now - DAY,
    ),
    count("object_purge WHERE retired_at<?", now - t.purgeOverdueMs),
    count(
      "mail_extraction WHERE state='unknown' AND reason='provider_unavailable' AND updated_at>=?",
      now - HOUR,
    ),
    count("mail_extraction WHERE state='pending' AND reason='budget_wait'"),
    count(
      "automation_call WHERE (state='pending' AND next_attempt_at<?) OR (state='sending' AND lease_until<?)",
      now - t.automationOverdueMs,
      now - t.automationOverdueMs,
    ),
  ]);
  const n = (index: number) => Number(results[index]?.results[0]?.n ?? 0);
  const size = (results[0]?.meta as { size_after?: unknown } | undefined)?.size_after;
  let journalBucket: HealthReport["journalBucket"] = "missing";
  if (env.ERASURE_JOURNAL)
    journalBucket = await env.ERASURE_JOURNAL.list({ limit: 1 }).then(
      () => "ok" as const,
      () => "failed" as const,
    );
  return {
    forwardOverdue: n(0),
    automationOverdue: n(8),
    heldCopiesOld: n(1),
    extractionOverdue: n(2),
    sendingOverdue: n(3),
    sendUnknownNew: n(4),
    purgeOverdue: n(5),
    aiProviderFailures: n(6),
    aiBudgetWaiting: n(7),
    databaseBytes: typeof size === "number" && Number.isFinite(size) ? size : null,
    journalBucket,
  };
}

/** Signals that need the owner, by stable event name. */
export function healthProblems(report: HealthReport): { event: string; fields: object }[] {
  const t = HEALTH_THRESHOLDS;
  const out: { event: string; fields: object }[] = [];
  const add = (event: string, fields: object) => out.push({ event: `ops.health.${event}`, fields });
  if (report.forwardOverdue) add("forward_stuck", { count: report.forwardOverdue });
  if (report.automationOverdue) add("automation_call_stuck", { count: report.automationOverdue });
  if (report.heldCopiesOld) add("held_copies_waiting", { count: report.heldCopiesOld });
  if (report.extractionOverdue) add("extraction_stuck", { count: report.extractionOverdue });
  if (report.sendingOverdue) add("send_stuck", { count: report.sendingOverdue });
  if (report.sendUnknownNew) add("send_unknown", { count: report.sendUnknownNew });
  if (report.purgeOverdue) add("purge_overdue", { count: report.purgeOverdue });
  if (report.aiProviderFailures >= t.aiFailuresPerHour)
    add("ai_unavailable", { lastHour: report.aiProviderFailures });
  if (report.aiBudgetWaiting >= t.aiBudgetWaiting)
    add("ai_budget_exhausted", { waiting: report.aiBudgetWaiting });
  if (report.databaseBytes !== null && report.databaseBytes >= t.databaseWarnBytes)
    add("database_size", {
      databaseBytes: report.databaseBytes,
      revisit: report.databaseBytes >= t.databaseRevisitBytes,
    });
  if (report.journalBucket !== "ok") add("journal_bucket", { journalBucket: report.journalBucket });
  return out;
}

/** Logs the hourly `ops.health` summary and one `error` per problem. */
export async function runHealthCheck(
  env: Pick<AppBindings, "DB" | "ERASURE_JOURNAL">,
  log: Logger,
  now = Date.now(),
) {
  const report = await checkServiceHealth(env, now);
  const problems = healthProblems(report);
  log.info("ops.health", { ...report, problems: problems.length });
  for (const problem of problems) log.error(problem.event, problem.fields as never);
  return { report, problems };
}
