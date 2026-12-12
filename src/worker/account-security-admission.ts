import type { Context } from "hono";
import type { AppEnv } from "./env.ts";
import type { SecurityActor } from "./account-security.ts";
import { AccountProtectionError } from "./account-security-error.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";

type Ctx = Context<AppEnv>;
type Eligibility = { sql: string; params: unknown[] };
type QuotaDiagnostic = { valid: string; retryMilliseconds: string; operation: string };
type DiagnosticRow = { eligible: number; valid?: number; retry_ms?: number | null };
const now = SECURITY_NOW_SQL;
const MAX_SAFE_INTEGER = 9_007_199_254_740_991;
const policy = {
  enrollment: {
    column: "enrollment_start_tat",
    accountBurst: 6,
    sessionBurst: 3,
    accountInterval: 300_000,
    sessionInterval: 300_000,
  },
  proof: {
    column: "proof_mint_tat",
    accountBurst: 4096,
    sessionBurst: 2048,
    accountInterval: 250,
    sessionInterval: 500,
  },
} as const;

/** A snapshot can select authority; only this transaction may admit its effect.
 * Deliberately does not reserve the business action proof during quota charging. */
function authority(c: Ctx, a: SecurityActor, extra: Eligibility): Eligibility {
  const scope = c.var.securityWriteScope?.predicate();
  return {
    sql: `EXISTS(SELECT 1 FROM session s JOIN account_security u ON u.user_id=s.user_id JOIN account_session_protection p ON p.session_id=s.id AND p.user_id=s.user_id JOIN account_security_environment e ON e.id='primary' WHERE s.id=? AND s.user_id=? AND s.expires_at>${now} AND u.epoch=? AND u.credential_pending IS NULL AND u.operator_blocked=0 AND p.epoch=u.epoch AND p.security_generation=? AND e.generation=?) AND (${extra.sql})${scope ? ` AND (${scope.sql})` : ""}`,
    params: [
      a.sessionId,
      a.userId,
      a.security.epoch,
      a.generation,
      a.generation,
      ...extra.params,
      ...(scope?.params ?? []),
    ],
  };
}
async function charge(
  c: Ctx,
  a: SecurityActor,
  extra: Eligibility,
  capacity: Eligibility,
  updates: D1PreparedStatement[],
  diagnostic?: QuotaDiagnostic,
) {
  const db = c.var.accountSecurityDB,
    id = crypto.randomUUID(),
    live = authority(c, a, extra);
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO batch_guard(id,verdict) SELECT ?,CASE WHEN (${live.sql}) AND (${capacity.sql}) THEN 1 ELSE 0 END`,
        )
        .bind(id, ...live.params, ...capacity.params),
      ...updates,
      db.prepare("DELETE FROM batch_guard WHERE id=?").bind(id),
    ]);
  } catch (error) {
    if (!(error instanceof Error) || !/batch_guard_admitted/.test(error.message)) throw error;
    // Only a known atomic refusal can be classified. Storage uncertainty stays
    // unknown; neither the quota transaction nor secret generation is retried.
    const current = authority(c, a, extra);
    const row = diagnostic
      ? await db
          .prepare(
            `SELECT CASE WHEN (${current.sql}) THEN 1 ELSE 0 END AS eligible, CASE WHEN (${diagnostic.valid}) THEN 1 ELSE 0 END AS valid, CASE WHEN (${diagnostic.valid}) THEN ${diagnostic.retryMilliseconds} ELSE NULL END AS retry_ms FROM account_security u JOIN account_session_protection p ON p.user_id=u.user_id WHERE u.user_id=? AND p.session_id=?`,
          )
          .bind(...current.params, a.userId, a.sessionId)
          .first<DiagnosticRow>()
      : await db
          .prepare(`SELECT 1 AS eligible WHERE ${current.sql}`)
          .bind(...current.params)
          .first<DiagnosticRow>();
    if (!row?.eligible)
      throw new AccountProtectionError(
        "security_conflict",
        "Security changed. Refresh before trying again.",
        409,
      );
    if (diagnostic) {
      if (row.valid !== 1 || !Number.isSafeInteger(row.retry_ms) || row.retry_ms! < 0)
        throw new AccountProtectionError(
          "account_protection_required",
          "Account protection is unavailable. Contact the operator.",
        );
      const seconds = Math.max(1, Math.ceil(row.retry_ms! / 1000));
      throw new AccountProtectionError(
        "security_rate_limited",
        `Too many ${diagnostic.operation}. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
        429,
      );
    }
    throw new AccountProtectionError(
      "security_rate_limited",
      "Too many security attempts. Try again after the current window.",
      429,
    );
  }
}
export async function admitSecurityOperation(
  c: Ctx,
  a: SecurityActor,
  kind: keyof typeof policy,
  eligibility: Eligibility,
) {
  const p = policy[kind],
    db = c.var.accountSecurityDB;
  const accountTolerance = (p.accountBurst - 1) * p.accountInterval,
    sessionTolerance = (p.sessionBurst - 1) * p.sessionInterval;
  const integer = (expression: string, limit: number) =>
    `(typeof(${expression})='integer' AND ${expression}>=0 AND ${expression}<=${limit})`;
  // Validate before any max/add: SQLite integer affinity alone does not reject
  // REAL, TEXT, negative or unsafe values in an INTEGER-declared column.
  const valid = `${integer(now, MAX_SAFE_INTEGER - Math.max(accountTolerance, sessionTolerance, p.accountInterval, p.sessionInterval))} AND ${integer(`u.${p.column}`, MAX_SAFE_INTEGER - p.accountInterval)} AND ${integer(`p.${p.column}`, MAX_SAFE_INTEGER - p.sessionInterval)}`;
  const updates = [
    db
      .prepare(
        `UPDATE account_security SET ${p.column}=max(${p.column},${now})+${p.accountInterval} WHERE user_id=?`,
      )
      .bind(a.userId),
    db
      .prepare(
        `UPDATE account_session_protection SET ${p.column}=max(${p.column},${now})+${p.sessionInterval} WHERE session_id=? AND user_id=?`,
      )
      .bind(a.sessionId, a.userId),
  ];
  if (kind === "proof")
    updates.push(
      db
        .prepare(
          `DELETE FROM account_action_proof WHERE id IN (SELECT id FROM account_action_proof WHERE user_id=? AND expires_at<=${now} ORDER BY expires_at,id LIMIT 64)`,
        )
        .bind(a.userId),
    );
  await charge(
    c,
    a,
    eligibility,
    {
      sql: `EXISTS(SELECT 1 FROM account_security u JOIN account_session_protection p ON p.user_id=u.user_id WHERE u.user_id=? AND p.session_id=? AND (${valid}) AND u.${p.column}<=${now}+${accountTolerance} AND p.${p.column}<=${now}+${sessionTolerance})`,
      params: [a.userId, a.sessionId],
    },
    updates,
    {
      valid,
      retryMilliseconds: `max(0,u.${p.column}-${now}-${accountTolerance},p.${p.column}-${now}-${sessionTolerance})`,
      operation: kind === "enrollment" ? "account-protection setup starts" : "action approvals",
    },
  );
}

/** Existing verification windows are separate from setup/proof admission. */
export async function chargeVerificationAttempt(c: Ctx, a: SecurityActor) {
  const db = c.var.accountSecurityDB;
  await charge(
    c,
    a,
    { sql: "1", params: [] },
    {
      sql: `EXISTS(SELECT 1 FROM account_security WHERE user_id=? AND (attempts_at<=${now}-900000 OR attempts<10)) AND EXISTS(SELECT 1 FROM account_session_protection WHERE session_id=? AND user_id=? AND (attempts_at<=${now}-600000 OR attempts<5))`,
      params: [a.userId, a.sessionId, a.userId],
    },
    [
      db
        .prepare(
          `UPDATE account_security SET attempts=CASE WHEN attempts_at<=${now}-900000 THEN 1 ELSE attempts+1 END,attempts_at=CASE WHEN attempts_at<=${now}-900000 THEN ${now} ELSE attempts_at END WHERE user_id=?`,
        )
        .bind(a.userId),
      db
        .prepare(
          `UPDATE account_session_protection SET attempts=CASE WHEN attempts_at<=${now}-600000 THEN 1 ELSE attempts+1 END,attempts_at=CASE WHEN attempts_at<=${now}-600000 THEN ${now} ELSE attempts_at END WHERE session_id=? AND user_id=?`,
        )
        .bind(a.sessionId, a.userId),
    ],
  );
}
