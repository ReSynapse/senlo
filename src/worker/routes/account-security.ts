import { erasureEntry } from "../erasure-journal.ts";
import type { Hono, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AppEnv } from "../env.ts";
import { handle } from "./handle.ts";
import * as contract from "../../core/contracts/account-security.ts";
import {
  readAccountSecurity,
  verifyPrimary,
  startEnrollment,
  confirmEnrollment,
  verifyFactor,
  recoverFactor,
  authorizeAction,
  regenerateRecovery,
  securityActor,
  securityBatch,
  securityDigest,
} from "../account-security.ts";
import { requireAccountSession, rateLimit, sessionUser } from "../middleware/session.ts";
import { recordTermsAcceptance, termsVersion, TERMS_CHANGED } from "../terms.ts";
import { readBounded } from "../read-bounded.ts";
import {
  confirmPasskeyReview,
  finishPasskeyRegistration,
  finishPasskeySignIn,
  listPasskeys,
  passkeyFactor,
  removePasskey,
  renamePasskey,
  startPasskeyAssertion,
  startPasskeyRegistration,
  startPasskeySignIn,
} from "../account-passkeys.ts";

const noStore: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  await next();
};
const primarySession: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.var.session) throw new HTTPException(401, { message: "Sign in to continue." });
  return noStore(c, next);
};
/** Forced replacement proof must bind the original bounded JSON bytes before
 * handle() consumes them. Rebuild only this small body for its normal parser;
 * cloning a consumed request or reserializing JSON loses that exact identity. */
const exactBody =
  (limit: number): MiddlewareHandler<AppEnv> =>
  async (c, next) => {
    if (c.req.header("content-type")?.toLowerCase().startsWith("application/json")) {
      const original = c.req.raw;
      const bytes = await readBounded(original.body, limit);
      c.req.raw = new Request(original, { method: "POST", body: bytes });
      c.set("securityRequestBodyHash", await securityDigest(bytes));
    }
    await next();
  };
const enrollmentBody = exactBody(contract.startAccountEnrollment.maxRequestBytes!);
export function accountSecurityRoutes(app: Hono<AppEnv>) {
  app.use("/api/account-security/*", async (c, next) =>
    c.req.method === "GET" ? next() : rateLimit((e) => e.AUTH_RATE_LIMITER, "auth")(c, next),
  );
  handle(app, contract.getAccountSecurity, primarySession, (c) => readAccountSecurity(c));
  // An existing account accepts a new terms version once (ADR 0153).
  handle(app, contract.acceptTerms, requireAccountSession, async (c, { body }) => {
    const current = termsVersion(c.env);
    if (!current || body.version !== current)
      throw new HTTPException(409, { message: TERMS_CHANGED });
    await recordTermsAcceptance(c.env.DB, sessionUser(c).id, current).run();
    c.var.event.set({ termsAccepted: current });
    return readAccountSecurity(c);
  });
  handle(app, contract.verifyAccountPrimary, primarySession, (c, { body }) =>
    verifyPrimary(c, body.password),
  );
  handle(app, contract.startAccountEnrollment, primarySession, enrollmentBody, (c) =>
    startEnrollment(c),
  );
  handle(app, contract.confirmAccountEnrollment, primarySession, (c, { body }) =>
    confirmEnrollment(c, body.enrollmentId, body.code),
  );
  handle(app, contract.verifyAccountFactor, primarySession, (c, { body }) =>
    verifyFactor(c, "code" in body ? body.code : passkeyFactor(c, body.passkey)),
  );
  handle(app, contract.recoverAccountFactor, primarySession, (c, { body }) =>
    recoverFactor(c, body.code),
  );
  handle(app, contract.authorizeAccountAction, primarySession, (c, { body }) => {
    const action = { method: body.method, path: body.path, bodySha256: body.bodySha256 };
    return authorizeAction(c, {
      ...action,
      proof: body.code ?? (body.passkey ? passkeyFactor(c, body.passkey, action) : undefined),
    });
  });
  // Passkeys and security keys (ADR 0234). Sign-in is the only signed-out pair.
  handle(app, contract.startPasskeySignIn, noStore, (c) => startPasskeySignIn(c));
  handle(app, contract.finishPasskeySignIn, noStore, (c, { body }) => finishPasskeySignIn(c, body));
  handle(app, contract.listAccountPasskeys, requireAccountSession, (c) => listPasskeys(c));
  handle(app, contract.startPasskeyRegistration, primarySession, (c, { body }) =>
    startPasskeyRegistration(c, body),
  );
  handle(app, contract.finishPasskeyRegistration, primarySession, (c, { body }) =>
    finishPasskeyRegistration(c, body),
  );
  handle(app, contract.startPasskeyAssertion, primarySession, (c, { body }) =>
    startPasskeyAssertion(c, body.action, body.purpose),
  );
  handle(app, contract.confirmPasskeyReview, requireAccountSession, (c) => confirmPasskeyReview(c));
  handle(app, contract.renameAccountPasskey, requireAccountSession, (c, { params, body }) =>
    renamePasskey(c, params.id, body.name),
  );
  handle(app, contract.removeAccountPasskey, requireAccountSession, (c, { params }) =>
    removePasskey(c, params.id),
  );
  handle(app, contract.regenerateAccountRecoveryCodes, requireAccountSession, (c) =>
    regenerateRecovery(c),
  );
  handle(app, contract.listAccountSessions, requireAccountSession, async (c) => {
    const result = await c.var.accountSecurityDB
      .prepare(
        "SELECT id,created_at,expires_at FROM session WHERE user_id=? AND expires_at>? ORDER BY created_at DESC,id LIMIT 100",
      )
      .bind(c.var.session!.user.id, Date.now())
      .all<{ id: string; created_at: number; expires_at: number }>();
    return {
      sessions: result.results.map((s) => ({
        id: s.id,
        createdAt: new Date(s.created_at).toISOString(),
        expiresAt: new Date(s.expires_at).toISOString(),
        current: s.id === c.var.session!.session.id,
      })),
    };
  });
  handle(app, contract.revokeAccountSessions, requireAccountSession, async (c) => {
    const a = await securityActor(c);
    await securityBatch(
      c,
      a,
      [
        c.var.accountSecurityDB
          .prepare("UPDATE account_security SET epoch=epoch+1,changed_at=? WHERE user_id=?")
          .bind(Date.now(), a.userId),
        c.var.accountSecurityDB.prepare("DELETE FROM oauth_consent WHERE user_id=?").bind(a.userId),
        c.var.accountSecurityDB
          .prepare("DELETE FROM oauth_access_token WHERE user_id=?")
          .bind(a.userId),
        c.var.accountSecurityDB
          .prepare("DELETE FROM oauth_refresh_token WHERE user_id=?")
          .bind(a.userId),
        c.var.accountSecurityDB.prepare("DELETE FROM session WHERE user_id=?").bind(a.userId),
      ],
      "1",
      [],
      erasureEntry("sessions_revoked", { userId: a.userId }),
    );
    await c.var.accountSecurityNotice("sessions_revoked", a.userId, a.security.epoch + 1);
    c.var.event.set({
      securityAction: "sessions_revoked",
      securityOutcome: "confirmed",
    });
    return { revoked: true as const };
  });
  handle(app, contract.revokeAccountSession, requireAccountSession, async (c, { params }) => {
    const a = await securityActor(c);
    const existing = await c.var.accountSecurityDB
      .prepare("SELECT id FROM session WHERE id=? AND user_id=?")
      .bind(params.id, a.userId)
      .first();
    if (!existing) throw new HTTPException(404, { message: "Session not found." });
    await securityBatch(
      c,
      a,
      [
        c.var.accountSecurityDB
          .prepare("DELETE FROM session WHERE id=? AND user_id=?")
          .bind(params.id, a.userId),
      ],
      "1",
      [],
      erasureEntry("sessions_revoked", { userId: a.userId, subjects: [params.id] }),
    );
    await c.var.accountSecurityNotice("sessions_revoked", a.userId, a.security.epoch);
    return { revoked: true as const };
  });
}
