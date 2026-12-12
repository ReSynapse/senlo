import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";

export const ACCOUNT_PROOF_SWEEP_LIMIT = 1024;
export const ACCOUNT_PENDING_SWEEP_LIMIT = 64;

/** Expiry never grants authority. Keep consumed live proofs for their in-flight
 * request and retain every active factor, moving step and admission counter. */
export async function sweepExpiredAccountSecurity(env: AppBindings) {
  assertLiveService(env);
  const proofs = await env.DB.prepare(
    `DELETE FROM account_action_proof WHERE id IN
      (SELECT id FROM account_action_proof WHERE expires_at<=${SECURITY_NOW_SQL}
       ORDER BY expires_at,id LIMIT ?)
     AND expires_at<=${SECURITY_NOW_SQL}`,
  )
    .bind(ACCOUNT_PROOF_SWEEP_LIMIT)
    .run();
  assertLiveService(env);
  const pending = await env.DB.prepare(
    `UPDATE account_factor SET pending_id=NULL,pending_session_id=NULL,
      pending_secret=NULL,pending_recovery_codes=NULL,pending_expires_at=NULL
     WHERE user_id IN
      (SELECT user_id FROM account_factor WHERE pending_expires_at<=${SECURITY_NOW_SQL}
       ORDER BY pending_expires_at,user_id LIMIT ?)
     AND pending_expires_at<=${SECURITY_NOW_SQL}`,
  )
    .bind(ACCOUNT_PENDING_SWEEP_LIMIT)
    .run();
  assertLiveService(env);
  const remaining = await env.DB.prepare(
    `SELECT
      (SELECT max(0,${SECURITY_NOW_SQL}-min(expires_at)) FROM account_action_proof
       WHERE expires_at<=${SECURITY_NOW_SQL}) AS proof_age,
      (SELECT max(0,${SECURITY_NOW_SQL}-min(pending_expires_at)) FROM account_factor
       WHERE pending_expires_at<=${SECURITY_NOW_SQL}) AS pending_age`,
  ).first<{ proof_age: number | null; pending_age: number | null }>();
  return {
    deletedProofs: proofs.meta.changes,
    clearedEnrollments: pending.meta.changes,
    oldestExpiredProofAgeMs: remaining?.proof_age ?? null,
    oldestExpiredEnrollmentAgeMs: remaining?.pending_age ?? null,
  };
}
