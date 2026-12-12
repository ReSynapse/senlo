import { resolve, sep } from "node:path";
import {
  initializeLocalAccountSecurity,
  runPrivateLocalSql,
  type LocalSecurityQuery,
} from "../../scripts/account-security/local-sql.ts";

/** Reserved local D1 only. Private bound files never enter the project scanner. */
export function accountSecurityLocal(localStateDir: string) {
  const state = resolve(localStateDir),
    allowed = resolve(".cloudflare/tophat") + sep;
  if (!state.startsWith(allowed))
    throw new Error("Account security fixture requires isolated local Tophat state.");
  const query = (queries: LocalSecurityQuery[]) => runPrivateLocalSql(state, queries);
  function owned(email: string) {
    if (!/^tophat\+[a-z0-9-]+@example\.test$/.test(email))
      throw new Error("Account security fixture requires an owned synthetic account.");
    return email;
  }
  return {
    async initialize() {
      await initializeLocalAccountSecurity(state);
    },
    async requireAccount(email: string) {
      const rows = await query([
        {
          sql: "UPDATE account_security SET required=1 WHERE user_id=(SELECT id FROM user WHERE email=? AND email_verified=1)",
          params: [owned(email)],
        },
        {
          sql: "SELECT count(*) AS ready FROM account_security u JOIN user a ON a.id=u.user_id WHERE a.email=? AND a.email_verified=1 AND u.required=1 AND u.operator_blocked=0 AND u.credential_pending IS NULL",
          params: [owned(email)],
        },
      ]);
      if (rows.length !== 1 || rows[0]?.ready !== 1)
        throw new Error("Synthetic account is not ready for the required-protection fixture.");
    },
    async expireRecentFactor(email: string) {
      const rows = await query([
        {
          sql: "UPDATE account_session_protection SET factor_at=? WHERE user_id=(SELECT id FROM user WHERE email=?) AND factor_at IS NOT NULL AND recovery_until IS NULL",
          params: [Date.now() - 6 * 60_000, owned(email)],
        },
        {
          sql: "SELECT count(*) AS aged FROM account_session_protection p JOIN user u ON u.id=p.user_id WHERE u.email=? AND p.factor_at<? AND p.recovery_until IS NULL",
          params: [owned(email), Date.now() - 5 * 60_000],
        },
      ]);
      if (rows.length !== 1 || rows[0]?.aged !== 1)
        throw new Error("Synthetic factor fixture did not age exactly one owned session.");
    },
  };
}
