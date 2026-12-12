import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "./env.ts";
import type { AccountDeletionWorkspace } from "../core/contracts/account-deletion.ts";
import { securityActor, securityBatch } from "./account-security.ts";
import { AccountProtectionError } from "./account-security-error.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import { erasureEntry, flushAfterCommit, journalStatement } from "./erasure-journal.ts";
import { accountErasureStatements } from "./restore-replay.ts";
import { forgetPolarCustomers } from "./billing/customer-erasure.ts";

type Ctx = Context<AppEnv>;
/** Same window as the existing primary ceremony (account-security.ts). */
const PRIMARY_MS = 10 * 60_000;
/** Paid or in-flight purchases would lose their only management surface. */
const OPEN_PURCHASE = "('awaiting_payment','paid','registering','action_required')";
const OWNER = (alias: string) => `(',' || replace(${alias}.role,' ','') || ',') LIKE '%,owner,%'`;

interface Row {
  id: string;
  name: string;
  owner: number;
  members: number;
  other_owners: number;
  paid: number;
  purchasing: number;
}

/** Sole-member workspaces are deleted; shared ones are left unless the user is
 * their only owner. Paid plans keep the existing organization-deletion rule. */
export async function planAccountDeletion(c: Ctx) {
  const userId = c.var.session!.user.id;
  const rows = await c.var.accountSecurityDB
    .prepare(
      `SELECT o.id,o.name,
        ${OWNER("m")} AS owner,
        (SELECT count(*) FROM member x WHERE x.organization_id=o.id) AS members,
        (SELECT count(*) FROM member x WHERE x.organization_id=o.id AND x.user_id<>m.user_id AND ${OWNER("x")}) AS other_owners,
        EXISTS (SELECT 1 FROM billing_account b WHERE b.organization_id=o.id AND b.plan<>'free') AS paid,
        EXISTS (SELECT 1 FROM domain_order d WHERE d.organization_id=o.id AND d.state IN ${OPEN_PURCHASE}) AS purchasing
      FROM member m JOIN organization o ON o.id=m.organization_id
      WHERE m.user_id=? ORDER BY o.created_at,o.id LIMIT 50`,
    )
    .bind(userId)
    .all<Row>();
  return rows.results.map((row): AccountDeletionWorkspace => {
    if (row.members <= 1) {
      const reason = row.paid ? "paid_plan" : row.purchasing ? "domain_purchase" : null;
      return { id: row.id, name: row.name, outcome: reason ? "blocked" : "delete", reason };
    }
    if (row.owner && !row.other_owners)
      return { id: row.id, name: row.name, outcome: "blocked", reason: "transfer_ownership" };
    return { id: row.id, name: row.name, outcome: "leave", reason: null };
  });
}

export async function readAccountDeletion(c: Ctx) {
  const password = await c.var.accountSecurityDB
    .prepare(
      "SELECT 1 AS ok FROM account WHERE user_id=? AND provider_id='credential' AND password IS NOT NULL LIMIT 1",
    )
    .bind(c.var.session!.user.id)
    .first();
  return { workspaces: await planAccountDeletion(c), passwordAvailable: Boolean(password) };
}

/** One guarded D1 batch: the fresh primary/MFA proof, the exact membership plan
 * and every deletion commit together or not at all (ADR 0125). */
export async function deleteAccount(c: Ctx, confirmation: string) {
  const a = await securityActor(c),
    user = c.var.session!.user;
  if (confirmation.trim().toLowerCase() !== user.email.toLowerCase())
    throw new HTTPException(422, { message: "Type your account email exactly to confirm." });
  const fresh = `EXISTS (SELECT 1 FROM account_session_protection WHERE session_id=? AND user_id=? AND primary_at<=${SECURITY_NOW_SQL} AND primary_at>${SECURITY_NOW_SQL}-${PRIMARY_MS})`;
  const primary = await c.var.accountSecurityDB
    .prepare(`SELECT ${fresh} AS ok`)
    .bind(a.sessionId, a.userId)
    .first<{ ok: number }>();
  if (!primary?.ok)
    throw new AccountProtectionError(
      "primary_required",
      "Confirm your password, or sign in again with SSO, before deleting your account.",
    );
  const plan = await planAccountDeletion(c);
  const blocked = plan.filter((item) => item.outcome === "blocked");
  if (blocked.length)
    throw new HTTPException(409, {
      message: `Transfer ownership, cancel the subscription or finish the domain purchase first: ${blocked.map((item) => item.name).join(", ")}.`,
    });
  const all = JSON.stringify(plan.map((item) => item.id)),
    removed = JSON.stringify(plan.filter((item) => item.outcome === "delete").map((i) => i.id)),
    owned = JSON.stringify(plan.filter((item) => item.outcome === "leave").map((item) => item.id)),
    now = Date.now(),
    db = c.var.accountSecurityDB,
    journal = erasureEntry(
      "account_deleted",
      { userId: a.userId, subjects: JSON.parse(removed) as string[] },
      now,
    );
  // A concurrent invitation, role change, purchase or new membership changes the
  // reviewed plan, so the whole batch is refused rather than applied partially.
  const condition = `(${fresh})
    AND (SELECT count(*) FROM member WHERE user_id=?)=json_array_length(?)
    AND NOT EXISTS (SELECT 1 FROM member WHERE user_id=? AND organization_id NOT IN (SELECT value FROM json_each(?)))
    AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE (SELECT count(*) FROM member x WHERE x.organization_id=j.value)<>1
      OR EXISTS (SELECT 1 FROM billing_account b WHERE b.organization_id=j.value AND b.plan<>'free')
      OR EXISTS (SELECT 1 FROM domain_order d WHERE d.organization_id=j.value AND d.state IN ${OPEN_PURCHASE}))
    AND NOT EXISTS (SELECT 1 FROM json_each(?) j JOIN member m ON m.organization_id=j.value AND m.user_id=? AND ${OWNER("m")}
      WHERE NOT EXISTS (SELECT 1 FROM member x WHERE x.organization_id=j.value AND x.user_id<>? AND ${OWNER("x")}))`;
  await securityBatch(
    c,
    a,
    [
      // Provider credentials this person authorized are theirs, even in a shared
      // workspace; workspace-owned rows cascade. Replay runs the same statements.
      ...accountErasureStatements(a.userId, JSON.parse(removed) as string[], now).map((statement) =>
        db.prepare(statement.sql).bind(...statement.params),
      ),
      // Identifier-only: the account and the workspaces deleted with it (ADR 0157).
      journalStatement(db, journal),
    ],
    condition,
    [a.sessionId, a.userId, a.userId, all, a.userId, all, removed, owned, a.userId, a.userId],
  );
  await flushAfterCommit({ DB: db, ERASURE_JOURNAL: c.env.ERASURE_JOURNAL }, [journal]);
  await forgetPolarCustomers(c, JSON.parse(removed) as string[]);
  c.var.event.set({
    accountDeleted: true,
    workspacesDeleted: plan.filter((item) => item.outcome === "delete").length,
    workspacesLeft: plan.filter((item) => item.outcome === "leave").length,
  });
  return { deleted: true as const };
}
