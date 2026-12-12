import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import { DAY_MS, SERVICE_POLICY } from "../core/contracts/service-policy.ts";

/** Rows removed per table per nightly run; the next night continues. */
export const SESSION_RETENTION_SWEEP_LIMIT = 1000;

/** Expired sessions keep the sign-in IP address and user agent. Keep them for
 * account-security review for a bounded period after expiry, then delete them;
 * expired verification rows grant nothing and go a day after expiry; closed
 * invitations go after their own period. Deleting a
 * session cascades its protection row and action proofs (ADR 0173). */
export async function sweepExpiredSessions(env: AppBindings) {
  assertLiveService(env);
  const sessionCutoff = SERVICE_POLICY.expiredSessionRetentionDays * DAY_MS;
  const sessions = await env.DB.prepare(
    `DELETE FROM session WHERE id IN
      (SELECT id FROM session WHERE expires_at<=${SECURITY_NOW_SQL}-? ORDER BY expires_at LIMIT ?)
     AND expires_at<=${SECURITY_NOW_SQL}-? RETURNING id`,
  )
    .bind(sessionCutoff, SESSION_RETENTION_SWEEP_LIMIT, sessionCutoff)
    .all();
  assertLiveService(env);
  const verifications = await env.DB.prepare(
    `DELETE FROM verification WHERE id IN
      (SELECT id FROM verification WHERE expires_at<=${SECURITY_NOW_SQL}-? ORDER BY expires_at LIMIT ?)
     AND expires_at<=${SECURITY_NOW_SQL}-? RETURNING id`,
  )
    .bind(DAY_MS, SESSION_RETENTION_SWEEP_LIMIT, DAY_MS)
    .all();
  assertLiveService(env);
  // Invitations keep the invitee's email. Signup admission and acceptance only
  // read pending, unexpired rows; the daily invite quota counts the last day.
  const invitationCutoff = SERVICE_POLICY.closedInvitationRetentionDays * DAY_MS;
  const closed = `(expires_at<=${SECURITY_NOW_SQL}-?1
    OR (status<>'pending' AND created_at<=${SECURITY_NOW_SQL}-?1))`;
  const invitations = await env.DB.prepare(
    `DELETE FROM invitation WHERE id IN
      (SELECT id FROM invitation WHERE ${closed} ORDER BY created_at LIMIT ?2)
     AND ${closed} RETURNING id`,
  )
    .bind(invitationCutoff, SESSION_RETENTION_SWEEP_LIMIT)
    .all();
  return {
    // Counted from RETURNING: D1's change count includes cascaded rows.
    deletedSessions: sessions.results.length,
    deletedVerifications: verifications.results.length,
    deletedInvitations: invitations.results.length,
  };
}
