/**
 * Operator suspension and sending stop (ADR 0154). Rows in `operator_restriction`
 * are both the current state and the audit: an active row has `lifted_at` NULL.
 * Only the operator script (`scripts/operator/restrict.ts`) writes them.
 */
import { SENDING_STOPPED_MESSAGE } from "../core/contracts/mail.ts";

export const RESTRICTION_KINDS = ["account_suspension", "sending_stop"] as const;
export type RestrictionKind = (typeof RESTRICTION_KINDS)[number];

export const ACCOUNT_SUSPENDED = "This account is suspended. Contact support.";
export const SENDING_STOPPED = SENDING_STOPPED_MESSAGE;

/** SQL predicate: no active restriction of `kind` for the subject bound at `?`. */
export function unrestrictedSql(kind: RestrictionKind, subject: string) {
  return `NOT EXISTS(SELECT 1 FROM operator_restriction r WHERE r.kind='${kind}' AND r.subject_id=${subject} AND r.lifted_at IS NULL)`;
}

export async function restricted(db: D1Database, kind: RestrictionKind, subjectId: string) {
  const row = await db
    .prepare(
      "SELECT 1 AS hit FROM operator_restriction WHERE kind=? AND subject_id=? AND lifted_at IS NULL",
    )
    .bind(kind, subjectId)
    .first<{ hit: number }>();
  return Boolean(row);
}

export const accountSuspended = (db: D1Database, userId: string) =>
  restricted(db, "account_suspension", userId);
export const sendingStopped = (db: D1Database, organizationId: string) =>
  restricted(db, "sending_stop", organizationId);

export interface OperatorStatement {
  sql: string;
  params: (string | number)[];
}

/** Reasons are operator notes kept in the audit. They must not carry mail
 * content or addresses, so the audit never needs erasure for them. */
export function operatorReason(value: string | undefined) {
  const reason = value?.trim() ?? "";
  if (reason.length < 8 || reason.length > 500)
    throw new Error("Give a reason of 8 to 500 characters.");
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(reason))
    throw new Error("Leave email addresses out of the reason; refer to IDs or a ticket.");
  if ([...reason].some((char) => char < " " || char === "\u007f"))
    throw new Error("The reason contains control characters.");
  return reason;
}

const SUBJECT = /^[A-Za-z0-9_-]{8,64}$/;
function subject(value: string | undefined, label: string) {
  if (!value || !SUBJECT.test(value)) throw new Error(`Give the ${label} ID.`);
  return value;
}

/**
 * The exact batch the operator script sends. Every statement is idempotent and
 * safe to repeat, so a lost reply is recovered by running the command again.
 */
export function operatorStatements(
  command: "suspend-account" | "lift-account" | "stop-sending" | "resume-sending",
  input: { subjectId?: string; reason?: string; now: number; id: string },
): OperatorStatement[] {
  const reason = operatorReason(input.reason);
  if (command === "suspend-account" || command === "lift-account") {
    const userId = subject(input.subjectId, "account");
    if (command === "lift-account")
      return [
        {
          sql: "UPDATE operator_restriction SET lifted_at=?,lift_reason=? WHERE kind='account_suspension' AND subject_id=? AND lifted_at IS NULL",
          params: [input.now, reason, userId],
        },
        history(userId),
      ];
    return [
      {
        sql: `INSERT INTO operator_restriction(id,kind,subject_id,reason,started_at) SELECT ?,'account_suspension',u.id,?,? FROM user u WHERE u.id=? AND ${unrestrictedSql("account_suspension", "u.id")}`,
        params: [input.id, reason, input.now, userId],
      },
      // Revocation repeats on every run; Better Auth refuses new sessions meanwhile.
      ...["session", "oauth_access_token", "oauth_refresh_token"].map((table) => ({
        sql: `DELETE FROM ${table} WHERE user_id=? AND EXISTS(SELECT 1 FROM operator_restriction r WHERE r.kind='account_suspension' AND r.subject_id=? AND r.lifted_at IS NULL)`,
        params: [userId, userId],
      })),
      history(userId),
    ];
  }
  const organizationId = subject(input.subjectId, "workspace");
  if (command === "resume-sending")
    return [
      {
        sql: "UPDATE operator_restriction SET lifted_at=?,lift_reason=? WHERE kind='sending_stop' AND subject_id=? AND lifted_at IS NULL",
        params: [input.now, reason, organizationId],
      },
      history(organizationId),
    ];
  return [
    {
      sql: `INSERT INTO operator_restriction(id,kind,subject_id,reason,started_at) SELECT ?,'sending_stop',o.id,?,? FROM organization o WHERE o.id=? AND ${unrestrictedSql("sending_stop", "o.id")}`,
      params: [input.id, reason, input.now, organizationId],
    },
    history(organizationId),
  ];
}

export function history(subjectId: string): OperatorStatement {
  return {
    sql: "SELECT id,kind,subject_id,reason,started_at,lifted_at,lift_reason FROM operator_restriction WHERE subject_id=? ORDER BY started_at",
    params: [subjectId],
  };
}

/** Maps an abuse report's address to IDs without echoing the address back. */
export function lookupStatement(input: { email?: string; address?: string }): OperatorStatement {
  if (input.email)
    return {
      sql: "SELECT u.id AS user_id,m.organization_id,m.role FROM user u LEFT JOIN member m ON m.user_id=u.id WHERE lower(u.email)=lower(?)",
      params: [input.email.trim()],
    };
  if (input.address)
    return {
      sql: "SELECT b.organization_id,b.id AS mailbox_id,m.user_id,m.role FROM mailbox b LEFT JOIN member m ON m.organization_id=b.organization_id WHERE b.address=lower(?)",
      params: [input.address.trim()],
    };
  throw new Error("Look up by --email (account) or --address (mailbox).");
}
