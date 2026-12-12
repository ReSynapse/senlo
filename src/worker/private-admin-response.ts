import type { Context } from "hono";
import { AccountProtectionError } from "./account-security-error.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import type { AppEnv } from "./env.ts";

/** Retain the exact request authority across private asynchronous generation.
 * This SELECT reserves no second proof and does not create permission. */
export async function withPrivateAdminResponseAuthority<T>(
  c: Context<AppEnv>,
  generate: () => Promise<T>,
  messages: { entry: string; changed: string },
  options: { verifiedEmail?: boolean } = {},
): Promise<T> {
  const session = c.var.session,
    organizationId = c.var.membership?.organizationId,
    scope = c.var.securityWriteScope;
  if (!session || !organizationId || session.session.activeOrganizationId !== organizationId)
    throw new AccountProtectionError("account_protection_required", messages.entry);
  const sessionId = session.session.id,
    userId = session.user.id,
    result = await generate();
  const security = scope?.predicate(),
    local =
      "EXISTS(SELECT 1 FROM account_security u LEFT JOIN account_factor f ON f.user_id=u.user_id WHERE u.user_id=s.user_id AND u.required=0 AND u.operator_blocked=0 AND u.factor_replacement_required=0 AND u.credential_pending IS NULL AND f.secret IS NULL)",
    allowed = await c.var.accountSecurityDB
      .prepare(
        `SELECT 1 AS admitted FROM session s JOIN member m ON m.user_id=s.user_id AND m.organization_id=s.active_organization_id WHERE s.id=? AND s.user_id=? AND s.active_organization_id=? AND s.expires_at>${SECURITY_NOW_SQL} AND (instr(','||m.role||',',',owner,')>0 OR instr(','||m.role||',',',admin,')>0) AND (${security?.sql ?? local}) ${options.verifiedEmail ? "AND EXISTS(SELECT 1 FROM user v WHERE v.id=s.user_id AND v.email_verified=1)" : ""} LIMIT 1`,
      )
      .bind(sessionId, userId, organizationId, ...(security?.params ?? []))
      .first<{ admitted: number }>();
  if (allowed?.admitted !== 1)
    throw new AccountProtectionError("account_protection_required", messages.changed);
  return result;
}
