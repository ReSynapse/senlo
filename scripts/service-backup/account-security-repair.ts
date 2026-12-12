/** Explicit post-restore credential invalidation. This never activates a service.
 * The caller is the offline custody adapter, after exact raw restore verification. */
import { randomUUID } from "node:crypto";

export interface AccountSecurityRepairInput {
  expectedGeneration: string | null;
  newGeneration: string;
  ownerUserId: string;
  ownerPasswordHash: string;
  ownerIdentityVerified: true;
}
export interface AccountSecurityRepairReceipt {
  operationId: string;
  ownerUserId: string;
  users: number;
  factorsInvalidated: number;
  sessionsInvalidated: number;
  grantsInvalidated: number;
  resetTokensInvalidated: number;
  linkedAccountsInvalidated: number;
  ssoProvidersInvalidated: number;
  serviceMode: "recovery";
  activation: false;
}
const generation = /^[A-Za-z0-9_-]{16,128}$/;
export async function repairRestoredAccountSecurity(
  db: D1Database,
  input: AccountSecurityRepairInput,
): Promise<AccountSecurityRepairReceipt> {
  if (
    !generation.test(input.newGeneration) ||
    (input.expectedGeneration !== null && !generation.test(input.expectedGeneration)) ||
    input.newGeneration === input.expectedGeneration ||
    !input.ownerUserId ||
    input.ownerUserId.length > 128 ||
    input.ownerPasswordHash.length < 32 ||
    input.ownerPasswordHash.length > 512 ||
    input.ownerIdentityVerified !== true
  )
    throw new Error("security_repair_refused");
  const operationId = randomUUID(),
    now = Date.now();
  const counts = await db
    .prepare(`SELECT
    (SELECT count(*) FROM user) users,
    (SELECT count(*) FROM account_factor) factors,
    (SELECT count(*) FROM session) sessions,
    (SELECT count(*) FROM oauth_consent) grants,
    (SELECT count(*) FROM verification) resetTokens,
    (SELECT count(*) FROM account WHERE provider_id<>'credential') linkedAccounts,
    (SELECT count(*) FROM sso_provider) ssoProviders`)
    .first<{
      users: number;
      factors: number;
      sessions: number;
      grants: number;
      resetTokens: number;
      linkedAccounts: number;
      ssoProviders: number;
    }>();
  if (!counts) throw new Error("security_repair_refused");
  const statements = [
    db
      .prepare(`INSERT INTO batch_guard(id,verdict) SELECT ?, CASE WHEN
      (SELECT generation FROM account_security_environment WHERE id='primary') IS ?
      AND NOT EXISTS (SELECT 1 FROM batch_guard)
      AND EXISTS (SELECT 1 FROM user WHERE id=?)
      AND NOT EXISTS (SELECT 1 FROM account_security WHERE typeof(epoch)<>'integer' OR epoch<0 OR epoch>9007199254740987)
      AND NOT EXISTS (SELECT 1 FROM account_security WHERE typeof(factor_replacement_required)<>'integer' OR factor_replacement_required NOT IN (0,1))
      AND NOT EXISTS (SELECT 1 FROM account WHERE provider_id='credential' GROUP BY user_id HAVING count(*)>1)
      THEN 1 ELSE 0 END`)
      .bind(operationId, input.expectedGeneration, input.ownerUserId),
    db.prepare("DELETE FROM account_action_proof"),
    db.prepare("DELETE FROM account_session_protection"),
    db.prepare("DELETE FROM oauth_access_token"),
    db.prepare("DELETE FROM oauth_refresh_token"),
    db.prepare("DELETE FROM oauth_consent"),
    db.prepare("DELETE FROM session"),
    db.prepare("DELETE FROM verification"),
    // Archived passkeys and security keys are credentials too (ADR 0234).
    db.prepare("DELETE FROM account_passkey"),
    db.prepare("DELETE FROM account_factor"),
    // Archived SSO links/configuration must not become a fresh enrollment path
    // after the owner is unblocked. Re-registration requires recovered assurance.
    db.prepare("DELETE FROM sso_provider"),
    db.prepare("DELETE FROM account WHERE provider_id<>'credential'"),
    // Block archived users before enabling any new environment authority. Only the
    // independently verified owner gets a new primary credential in this operation.
    db
      .prepare(`INSERT INTO account_security(user_id,epoch,changed_at,required,operator_blocked,attempts_at,attempts)
      SELECT id,1,?,1,1,0,0 FROM user WHERE 1
      ON CONFLICT(user_id) DO UPDATE SET epoch=account_security.epoch+1,
      changed_at=excluded.changed_at,required=1,operator_blocked=1,
      credential_pending=NULL`)
      .bind(now),
    db
      .prepare("UPDATE account SET password=NULL,updated_at=? WHERE provider_id='credential'")
      .bind(now),
    db
      .prepare(
        "UPDATE account SET password=?,updated_at=? WHERE user_id=? AND provider_id='credential'",
      )
      .bind(input.ownerPasswordHash, now, input.ownerUserId),
    db
      .prepare(`INSERT INTO account(id,account_id,provider_id,user_id,password,created_at,updated_at)
      SELECT ?,?,'credential',?,?,?,? WHERE NOT EXISTS
      (SELECT 1 FROM account WHERE user_id=? AND provider_id='credential')`)
      .bind(
        randomUUID(),
        input.ownerUserId,
        input.ownerUserId,
        input.ownerPasswordHash,
        now,
        now,
        input.ownerUserId,
      ),
    db
      .prepare("UPDATE user SET email_verified=1,updated_at=? WHERE id=?")
      .bind(now, input.ownerUserId),
    db
      .prepare(
        "UPDATE account_security SET operator_blocked=0,factor_replacement_required=0 WHERE user_id=?",
      )
      .bind(input.ownerUserId),
    db
      .prepare(`INSERT INTO account_security_environment(id,generation) VALUES('primary',?)
      ON CONFLICT(id) DO UPDATE SET generation=excluded.generation`)
      .bind(input.newGeneration),
    db.prepare("DELETE FROM batch_guard WHERE id=?").bind(operationId),
  ];
  await db.batch(statements);
  return {
    operationId,
    ownerUserId: input.ownerUserId,
    users: counts.users,
    factorsInvalidated: counts.factors,
    sessionsInvalidated: counts.sessions,
    grantsInvalidated: counts.grants,
    resetTokensInvalidated: counts.resetTokens,
    linkedAccountsInvalidated: counts.linkedAccounts,
    ssoProvidersInvalidated: counts.ssoProviders,
    serviceMode: "recovery",
    activation: false,
  };
}
