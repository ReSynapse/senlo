import type { Context, Hono, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  requestMailInvoiceFacts,
  getMailInvoiceFacts,
} from "../../core/contracts/mail-invoice-facts.ts";
import type { AppEnv } from "../env.ts";
import {
  readMailInvoiceFactsForReview,
  requestMailInvoiceFactsForReview,
} from "../mail-invoice-facts.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  rateLimit,
  sessionUser,
} from "../middleware/session.ts";
import { withPrivateAdminResponseAuthority } from "../private-admin-response.ts";
import { handle } from "./handle.ts";
import type { SecurityWriteScope } from "../account-security-guard.ts";
import { requestMailDetails, getMailDetails } from "../../core/contracts/mail-details.ts";
import { readMailDetails, requestMailDetails as analyzeMailDetails } from "../mail-details.ts";
import { SECURITY_NOW_SQL } from "../account-security-clock.ts";
import { getMailNextSteps, requestMailNextSteps } from "../../core/contracts/mail-next-steps.ts";
import { readMailNextSteps, requestMailNextSteps as analyzeNextSteps } from "../mail-next-steps.ts";

async function assertVerified(c: Context<AppEnv>) {
  const current = await c.var.accountSecurityDB
    .prepare("SELECT 1 AS verified FROM user WHERE id=? AND email_verified=1")
    .bind(sessionUser(c).id)
    .first<{ verified: number }>();
  if (current?.verified !== 1)
    throw new HTTPException(403, {
      message: "Verify your account email before analyzing mail.",
    });
}
const requireVerified: MiddlewareHandler<AppEnv> = async (c, next) => {
  await assertVerified(c);
  await next();
};
async function withVerifiedPostAuthority<T>(
  c: Context<AppEnv>,
  generate: () => Promise<T>,
  messages: { entry: string; changed: string },
) {
  const original = c.var.securityWriteScope,
    session = c.var.session,
    organizationId = c.var.membership.organizationId;
  if (!session || !c.env.securityDispatch)
    throw new HTTPException(403, { message: "Refresh account protection before continuing." });
  const sessionId = session.session.id,
    userId = session.user.id;
  const scope: SecurityWriteScope = {
    predicate() {
      const security = original?.predicate();
      // Preserve the existing local-unprotected exception exactly. Verification,
      // current admin membership and exact session ownership are additional
      // requirements for this one review POST, including final DB/AI admission.
      const local = original
        ? "1"
        : "EXISTS(SELECT 1 FROM account_security u LEFT JOIN account_factor f ON f.user_id=u.user_id WHERE u.user_id=s.user_id AND u.required=0 AND u.operator_blocked=0 AND u.factor_replacement_required=0 AND u.credential_pending IS NULL AND f.secret IS NULL)";
      return {
        sql: `(${security?.sql ?? "1"}) AND EXISTS(SELECT 1 FROM session s JOIN user v ON v.id=s.user_id JOIN member m ON m.user_id=s.user_id AND m.organization_id=s.active_organization_id WHERE s.id=? AND s.user_id=? AND s.active_organization_id=? AND s.expires_at>${SECURITY_NOW_SQL} AND v.email_verified=1 AND (instr(','||m.role||',',',owner,')>0 OR instr(','||m.role||',',',admin,')>0) AND (${local}))`,
        params: [...(security?.params ?? []), sessionId, userId, organizationId],
      };
    },
    reserve(db) {
      return original?.reserve(db) ?? [];
    },
  };
  // Both the existing securityD1 closure and original guarded AI dispatch read
  // this request-local scope. No extra wrapper can insert an await after its
  // final verified admission. Restore only after the private response fence.
  c.var.setSecurityWriteScope(scope);
  try {
    return await withPrivateAdminResponseAuthority(c, generate, messages, { verifiedEmail: true });
  } finally {
    c.var.setSecurityWriteScope(original);
  }
}
export function mailInvoiceFactsRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership, requireAdmin, requireVerified] as const,
    messages = {
      entry: "Refresh before reviewing invoice facts.",
      changed: "Review authority changed. Refresh before continuing.",
    };
  const nextStepMessages = {
    entry: "Refresh before finding next steps.",
    changed: "Review authority changed. Refresh before continuing.",
  };
  handle(
    app,
    requestMailNextSteps,
    ...guards,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-next-steps"),
    async (c, { params, body }) => ({
      facts: await withVerifiedPostAuthority(
        c,
        () =>
          analyzeNextSteps(
            c.env,
            c.var.membership.organizationId,
            sessionUser(c).id,
            params.id,
            body,
          ),
        nextStepMessages,
      ),
    }),
  );
  handle(app, getMailNextSteps, ...guards, async (c, { params, query }) => ({
    facts: await withPrivateAdminResponseAuthority(
      c,
      () => readMailNextSteps(c.env, c.var.membership.organizationId, params.id, query),
      nextStepMessages,
      { verifiedEmail: true },
    ),
  }));
  handle(
    app,
    requestMailDetails,
    ...guards,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-details"),
    async (c, { params, body }) => ({
      facts: await withVerifiedPostAuthority(
        c,
        () =>
          analyzeMailDetails(
            c.env,
            c.var.membership.organizationId,
            sessionUser(c).id,
            params.id,
            body,
          ),
        messages,
      ),
    }),
  );
  handle(app, getMailDetails, ...guards, async (c, { params, query }) => ({
    facts: await withPrivateAdminResponseAuthority(
      c,
      () => readMailDetails(c.env, c.var.membership.organizationId, params.id, query),
      messages,
      { verifiedEmail: true },
    ),
  }));
  handle(
    app,
    requestMailInvoiceFacts,
    ...guards,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-invoice-facts"),
    async (c, { params, body }) => ({
      facts: await withVerifiedPostAuthority(
        c,
        () =>
          requestMailInvoiceFactsForReview(
            c.env,
            c.var.membership.organizationId,
            sessionUser(c).id,
            params.id,
            body,
          ),
        messages,
      ),
    }),
  );
  handle(app, getMailInvoiceFacts, ...guards, async (c, { params, query }) => ({
    facts: await withPrivateAdminResponseAuthority(
      c,
      () => readMailInvoiceFactsForReview(c.env, c.var.membership.organizationId, params.id, query),
      messages,
      { verifiedEmail: true },
    ),
  }));
}
