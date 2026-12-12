import { erasureEntry, recordProviderErasure } from "./erasure-journal.ts";
import { settleLeftMember } from "./workspace-erasure.ts";
import type { Context } from "hono";
import type { AppEnv } from "./env.ts";
import { createAuthEndpoint, createAuthMiddleware, APIError } from "better-auth/api";
import { deleteSessionCookie, setSessionCookie } from "better-auth/cookies";
import { z } from "zod";
import {
  capturePrimaryEvidence,
  ensureAccountSecurity,
  recordCreatedSession,
  securityGeneration,
  type PrimaryEvidence,
  validateFactorKey,
  securityActor,
} from "./account-security.ts";
import {
  createSecurityScope,
  createAgentSecurityScope,
  assertSecurityDispatch,
} from "./account-security-guard.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import { AccountProtectionError } from "./account-security-error.ts";
import { emailLinkTarget } from "./auth-links.ts";
import { reserveSignIn, settleSignIn, type SignInReservation } from "./account-security-sign-in.ts";
import { ACCOUNT_SUSPENDED, accountSuspended } from "./operator-restrictions.ts";
import { termsRequirement, TERMS_REQUIRED } from "./terms.ts";
import { publicMailDomain } from "./public-mail.ts";
import { readActiveOrganization } from "./organization-read.ts";

/** HTTP has no route for this endpoint. Only the already-committed ceremony calls it. */
export function protectionCookiePlugin(db: D1Database, generation: string) {
  return {
    id: "account-protection-cookie" as const,
    endpoints: {
      securitySessionCookie: createAuthEndpoint.serverOnly(
        {
          method: "POST",
          body: z.object({ token: z.string().min(1).max(256) }),
        },
        async (ctx) => {
          const value = await ctx.context.internalAdapter.findSession(ctx.body.token);
          if (!value) throw new APIError("UNAUTHORIZED");
          const valid = await db
            .prepare(
              "SELECT 1 AS ok FROM account_session_protection p JOIN account_security u ON u.user_id=p.user_id JOIN account_factor f ON f.user_id=p.user_id JOIN account_security_environment e ON e.id='primary' WHERE p.session_id=? AND p.user_id=? AND p.epoch=u.epoch AND p.security_generation=? AND e.generation=? AND f.security_generation=? AND p.factor_generation=f.generation AND p.factor_at IS NOT NULL AND p.recovery_until IS NULL AND u.credential_pending IS NULL AND u.operator_blocked=0 AND u.factor_replacement_required=0",
            )
            .bind(value.session.id, value.user.id, generation, generation, generation)
            .first();
          if (!valid) throw new APIError("UNAUTHORIZED");
          await setSessionCookie(ctx, value);
          return ctx.json({ ok: true });
        },
      ),
      /** A session for an account whose passkey assertion was just verified
       * (ADR 0234). It sets no cookie: the session is unassured until the
       * caller's guarded batch records the proof, and `securitySessionCookie`
       * signs a cookie only for an assured one. Session hooks still refuse a
       * suspended account and choose the active workspace. */
      passkeySession: createAuthEndpoint.serverOnly(
        {
          method: "POST",
          body: z.object({ userId: z.string().min(1).max(128) }),
        },
        async (ctx) => {
          const session = await ctx.context.internalAdapter.createSession(ctx.body.userId);
          const value = session
            ? await ctx.context.internalAdapter.findSession(session.token)
            : null;
          if (!session || !value) throw new APIError("UNAUTHORIZED");
          return ctx.json({ id: session.id, token: session.token, value });
        },
      ),
    },
  };
}
const byEmail = new Set(["/sign-in/email", "/request-password-reset", "/send-verification-email"]);
/** The account email behind a reserved platform address or an accepted address grant
 * (ADR 0190); anything else is returned as typed. Unknown addresses fall through, so the
 * answer matches any unknown email. */
async function accountEmail(env: AppEnv["Bindings"], typed: string) {
  const address = typed.trim().toLowerCase();
  let domain: string | undefined;
  try {
    domain = publicMailDomain(env);
  } catch {
    return typed; // A misconfigured platform domain must not break email sign-in.
  }
  if (!domain || !address.endsWith(`@${domain}`))
    return (await grantedEmail(env, address)) ?? typed;
  const row = await env.DB.prepare(
    "SELECT u.email FROM public_address_reservation r JOIN user u ON u.id=r.user_id WHERE r.address=? LIMIT 1",
  )
    .bind(address)
    .first<{ email: string }>();
  return row?.email ?? typed;
}
/** A granted address signs in only while its grant and the domain's claim are current.
 * An account whose own email is that address keeps it: a grant never takes over a login. */
async function grantedEmail(env: AppEnv["Bindings"], address: string) {
  if (!address.includes("@") || address.length > 254) return null;
  const row = await env.DB.prepare(
    `SELECT u.email FROM address_grant g
     JOIN user u ON u.id = g.user_id
     JOIN mailbox b ON b.id = g.mailbox_id AND b.address = g.address
     JOIN mail_domain d ON d.id = g.domain_id AND d.organization_id = g.organization_id AND d.state = 'active'
     JOIN domain_claim c ON c.domain_id = d.id AND c.name = d.name
     WHERE g.address = ? AND g.state = 'active'
       AND NOT EXISTS (SELECT 1 FROM user own WHERE lower(own.email) = g.address) LIMIT 1`,
  )
    .bind(address)
    .first<{ email: string }>();
  return row?.email ?? null;
}
const anonymous = new Set([
  "/get-session",
  "/sign-in/email",
  "/sign-up/email",
  "/sign-in/sso",
  "/sign-out",
  "/send-verification-email",
  "/verify-email",
  "/request-password-reset",
  "/reset-password",
  "/oauth2/jwks",
  "/jwks",
  "/oauth2/register",
  "/oauth2/register-client",
]);
/** Session-bearing endpoints open before terms acceptance (ADR 0153): account
 * controls a person needs to review, secure or leave the account. Sign-out and
 * get-session are anonymous above; agent authorization (`/oauth2/*`) is gated
 * where the agent reads data, at the MCP endpoint. */
const termsExempt = (path: string) =>
  [
    "/change-password",
    "/list-sessions",
    "/revoke-session",
    "/revoke-sessions",
    "/revoke-other-sessions",
  ].includes(path) || path.startsWith("/oauth2/");
const suspendedSession = () =>
  new APIError("FORBIDDEN", { code: "ACCOUNT_SUSPENDED", message: ACCOUNT_SUSPENDED });
const callback = (path: string) =>
  /^\/sso\/callback(?:\/[^/]+)?$/.test(path) ||
  /^\/sso\/saml2\/sp\/(?:acs|metadata|slo)\/[^/]+$/.test(path) ||
  /^\/reset-password\/[^/]+$/.test(path);
const ssoCallback = (path: string) =>
  /^\/sso\/callback(?:\/[^/]+)?$/.test(path) || /^\/sso\/saml2\/sp\/acs\/[^/]+$/.test(path);
async function base64UrlDigest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}
const invalidAgentGrant = () =>
  new APIError("BAD_REQUEST", {
    error: "invalid_grant",
    error_description: "Reconnect this agent.",
  });

export function accountAuthPolicy(
  c: Context<AppEnv>,
  options: {
    beforeOrganizationDeletion?(organizationId: string, userId: string): Promise<void>;
  } = {},
) {
  const evidence = new Map<string, PrimaryEvidence>(),
    startedAt = Date.now();
  // Set once a refresh grant passed this hook; the after hook renews its session only
  // if the provider then issued tokens (ADR 0224).
  let agentRefresh: { sessionId: string; userId: string; clientId: string } | undefined;
  let revocationNotice: { userId: string; epoch: number } | undefined,
    signIn: SignInReservation | undefined;
  return {
    before: createAuthMiddleware(async (ctx) => {
      // This operation ID is supplied by Better Auth's server API dispatcher.
      // The endpoint is SERVER_ONLY and has no HTTP path; its own handler checks
      // the exact already-committed session before signing a cookie.
      const operation = (ctx as typeof ctx & { operationId?: string }).operationId;
      if (operation === "securitySessionCookie" || operation === "passkeySession") return;
      const path = ctx.path;
      if (!path) return;
      const flow =
        path === "/request-password-reset" || /^\/reset-password\/[^/]+$/.test(path)
          ? "reset"
          : [
                "/sign-up/email",
                "/sign-in/email",
                "/send-verification-email",
                "/verify-email",
              ].includes(path)
            ? "verification"
            : null;
      if (flow) {
        const target =
          path === "/request-password-reset"
            ? ctx.body?.redirectTo
            : (ctx.body?.callbackURL ?? ctx.query?.callbackURL);
        const policy = {
          baseURL: c.env.APP_URL || new URL(c.req.url).origin,
          mobileAppScheme: c.env.MOBILE_APP_SCHEME,
          development: c.env.APP_ENV === "development",
        };
        if (
          (target !== undefined && typeof target !== "string") ||
          !emailLinkTarget(target, flow, policy)
        )
          throw new APIError("FORBIDDEN", {
            code: "INVALID_CALLBACK_URL",
            message: "This link can return only to this app's account pages.",
          });
      }
      // A platform address stands in for its account's email, so people sign in,
      // reset and verify with the address they use (ADR 0177).
      const email =
        byEmail.has(path) && typeof ctx.body?.email === "string"
          ? await accountEmail(c.env, ctx.body.email)
          : undefined;
      if (path === "/sign-in/email" && email) {
        // Charged per account email before the password check, identically for
        // unknown accounts; never shared with signed-in factor verification.
        signIn = await reserveSignIn(c.var.accountSecurityDB, ctx, {
          email,
          ip: c.req.header("cf-connecting-ip") ?? "local",
        });
        const row = await c.env.DB.prepare("SELECT id FROM user WHERE lower(email)=? LIMIT 1")
          .bind(email.toLowerCase())
          .first<{ id: string }>();
        if (row)
          evidence.set(
            row.id,
            await capturePrimaryEvidence(c.env.DB, row.id, "password", securityGeneration(c.env)),
          );
      }
      const resolved =
        email && email !== ctx.body.email
          ? { context: { body: { ...ctx.body, email } } }
          : undefined;
      if (path === "/oauth2/authorize" || path === "/oauth2/continue") {
        const candidate = ctx.context.session;
        const current = candidate
          ? await ctx.context.internalAdapter.findSession(candidate.session.token)
          : await c.var.auth.api.getSession({
              headers: ctx.headers ?? c.req.raw.headers,
              query: { disableCookieCache: true },
            });
        if (!current) return; // The provider owns its signed login continuation.
        if (await accountSuspended(c.var.accountSecurityDB, current.user.id))
          throw suspendedSession();
        c.set("session", current);
      }
      if (path === "/oauth2/token") {
        const kind = ctx.body?.grant_type;
        if (kind !== "refresh_token" && kind !== "authorization_code") return;
        const token = kind === "refresh_token" ? ctx.body.refresh_token : ctx.body.code;
        if (typeof token !== "string") return;
        const provider = ctx.context.getPlugin("oauth-provider")?.options;
        if ((provider?.storeTokens ?? "hashed") !== "hashed") throw invalidAgentGrant();
        const stored = await base64UrlDigest(token);
        let userId: string | undefined,
          sessionId: string | null | undefined,
          refreshClient: string | undefined;
        if (kind === "refresh_token") {
          const row = await c.env.DB.prepare(
            "SELECT user_id,session_id,client_id FROM oauth_refresh_token WHERE token=? LIMIT 1",
          )
            .bind(stored)
            .first<{ user_id: string; session_id: string | null; client_id: string }>();
          userId = row?.user_id;
          sessionId = row?.session_id;
          refreshClient = row?.client_id;
        } else {
          // Verification identifiers are hashed again at rest (storeIdentifier);
          // the single-hashed form matches codes issued before that change.
          const row = await c.env.DB.prepare(
            "SELECT value FROM verification WHERE identifier IN (?,?) AND expires_at>? LIMIT 1",
          )
            .bind(await base64UrlDigest(stored), stored, Date.now())
            .first<{ value: string }>();
          if (row)
            try {
              const value: unknown = JSON.parse(row.value);
              if (
                value &&
                typeof value === "object" &&
                "type" in value &&
                value.type === "authorization_code" &&
                "userId" in value &&
                typeof value.userId === "string" &&
                "sessionId" in value &&
                typeof value.sessionId === "string"
              ) {
                userId = value.userId;
                sessionId = value.sessionId;
              }
            } catch {
              /* malformed stored grants remain unusable */
            }
        }
        if (!userId || !(await eligibleAgentSession(c, userId, sessionId)))
          throw invalidAgentGrant();
        const identity = await c.env.DB.prepare(
          "SELECT token FROM session WHERE id=? AND user_id=?",
        )
          .bind(sessionId, userId)
          .first<{ token: string }>();
        const live = identity
          ? await ctx.context.internalAdapter.findSession(identity.token)
          : null;
        if (!live) throw invalidAgentGrant();
        if (kind === "refresh_token" && sessionId && refreshClient)
          agentRefresh = { sessionId, userId, clientId: refreshClient };
        c.set("session", live);
        c.var.setSecurityWriteScope(await createAgentSecurityScope(c, await securityActor(c)));
        return;
      }
      if (path === "/oauth2/register" || path === "/oauth2/register-client") {
        const current = await c.var.auth.api.getSession({
          headers: ctx.headers ?? c.req.raw.headers,
          query: { disableCookieCache: true },
        });
        if (current) {
          c.set("session", current);
          if (!c.var.securityWriteScope) c.var.setSecurityWriteScope(await createSecurityScope(c));
        }
        return;
      }
      // Better Auth reads this endpoint's session without hooks; resolving it here
      // first ends a suspended account's raced session (get-session after hook).
      if (path === "/send-verification-email" && (ctx.headers ?? c.req.raw.headers).has("cookie"))
        await c.var.auth.api.getSession({
          headers: ctx.headers ?? c.req.raw.headers,
          query: { disableCookieCache: true },
        });
      if (anonymous.has(path) || callback(path)) return resolved;
      const session =
        path === "/oauth2/authorize" || path === "/oauth2/continue"
          ? c.var.session
          : await c.var.auth.api.getSession({
              headers: ctx.headers ?? c.req.raw.headers,
              query: { disableCookieCache: true },
            });
      c.set("session", session);
      if (!session)
        throw new APIError("UNAUTHORIZED", {
          code: "UNAUTHORIZED",
          message: "Sign in to continue.",
        });
      // The endpoint's own session middleware would read the same session and
      // user again; this request just read them fresh, with the suspension check.
      if (path !== "/oauth2/authorize" && path !== "/oauth2/continue")
        ctx.context.session = session;
      // Read alongside the protection checks; applied after them, as before.
      const terms = termsExempt(path)
        ? Promise.resolve(null)
        : termsRequirement(c.env, c.var.accountSecurityDB, session.user.id);
      terms.catch(() => {});
      try {
        if (path === "/list-sessions" && (await securityActor(c)).mandatory)
          throw new APIError("FORBIDDEN", {
            code: "safe_session_endpoint_required",
            message: "Use the account security sessions screen to review or revoke sessions.",
          });
        if (!c.var.securityWriteScope) c.var.setSecurityWriteScope(await createSecurityScope(c));
        if (await terms)
          throw new APIError("FORBIDDEN", { code: "TERMS_REQUIRED", message: TERMS_REQUIRED });
        if (path === "/organization/delete" && typeof ctx.body?.organizationId === "string")
          await options.beforeOrganizationDeletion?.(ctx.body.organizationId, session.user.id);
        if (["/revoke-session", "/revoke-sessions", "/revoke-other-sessions"].includes(path)) {
          const a = await securityActor(c);
          const target =
            path === "/revoke-session" && typeof ctx.body?.token === "string"
              ? await c.var.accountSecurityDB
                  .prepare("SELECT id FROM session WHERE token=? AND user_id=?")
                  .bind(ctx.body.token, a.userId)
                  .first()
              : path === "/revoke-other-sessions"
                ? await c.var.accountSecurityDB
                    .prepare(
                      "SELECT id FROM session WHERE user_id=? AND id<>? AND expires_at>? LIMIT 1",
                    )
                    .bind(a.userId, a.sessionId, Date.now())
                    .first()
                : true;
          if (target) revocationNotice = { userId: a.userId, epoch: a.security.epoch };
        }
        // Better Auth's resend skips beforeCreateInvitation and mails the old
        // invitation again. A fresh invitation replaces the pending one
        // (cancelPendingInvitationsOnReInvite), so the verified-inviter check,
        // sending stop and daily quota apply to every invitation mail.
        if (path === "/organization/invite-member" && ctx.body?.resend === true)
          return { context: { body: { ...ctx.body, resend: false } } };
        // The app reads its active organization at start-up; answer it in one D1
        // batch, after the checks above. Anything else goes to Better Auth's endpoint.
        const activeOrganizationId = c.var.session?.session.activeOrganizationId;
        if (
          path === "/organization/get-full-organization" &&
          activeOrganizationId &&
          !ctx.query?.organizationId &&
          !ctx.query?.organizationSlug &&
          ctx.query?.membersLimit === undefined
        ) {
          const full = await readActiveOrganization(
            c.var.db,
            activeOrganizationId,
            session.user.id,
          );
          if (full) return ctx.json(full);
        }
      } catch (error) {
        if (error instanceof AccountProtectionError)
          throw new APIError("FORBIDDEN", {
            code: error.code,
            message: error.message,
          });
        throw error;
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      const current = ctx.context.newSession,
        path = ctx.path;
      // Every session read, HTTP or internal (loadSession, the hook above), passes
      // here. A suspended account's session, one that raced the suspension
      // batch, ends on first use and reads as signed out (ADR 0154).
      if (path === "/get-session") {
        const value = ctx.context.returned as {
          session?: { id?: unknown };
          user?: { id?: unknown };
        } | null;
        const userId = value?.user?.id,
          sessionId = value?.session?.id;
        if (typeof userId !== "string" || typeof sessionId !== "string") return;
        // loadSession's own read for a route behind requireAccountSession: the
        // security actor read checks suspension instead, before the handler.
        if (c.var.screenSessionInActorRead) return;
        if (!(await accountSuspended(c.var.accountSecurityDB, userId))) return;
        await c.var.accountSecurityDB
          .prepare("DELETE FROM session WHERE id=? AND user_id=?")
          .bind(sessionId, userId)
          .run();
        c.var.event.set({ restricted: "account" });
        deleteSessionCookie(ctx);
        return ctx.json(null);
      }
      if (path === "/oauth2/token") {
        await assertSecurityDispatch(c);
        const issued = ctx.context.returned;
        if (
          agentRefresh &&
          issued &&
          !(issued instanceof APIError) &&
          typeof issued === "object" &&
          "access_token" in issued &&
          typeof issued.access_token === "string"
        )
          try {
            await keepAgentSession(c, agentRefresh);
          } catch {
            // The refresh already rotated; a missed renewal is retried by the next one.
            c.var.log.error("agent.session_renewal_failed");
          }
      }
      if (path === "/sign-in/email" && signIn && current)
        await settleSignIn(c.var.accountSecurityDB, ctx, signIn);
      const outcome = ctx.context.returned;
      if (
        revocationNotice &&
        path &&
        ["/revoke-session", "/revoke-sessions", "/revoke-other-sessions"].includes(path) &&
        outcome &&
        typeof outcome === "object" &&
        "status" in outcome &&
        outcome.status === true
      ) {
        await c.var.accountSecurityNotice(
          "sessions_revoked",
          revocationNotice.userId,
          revocationNotice.epoch,
        );
        await recordProviderErasure(
          c,
          erasureEntry("sessions_revoked", { userId: revocationNotice.userId }),
        );
      }
      // Better Auth has no hook for leaving; the person's own Drive files and
      // the journal row follow its commit, and a nightly sweep retries (ADR 0217).
      if (
        path === "/organization/leave" &&
        c.var.session &&
        outcome &&
        typeof outcome === "object" &&
        "organizationId" in outcome &&
        typeof outcome.organizationId === "string" &&
        "userId" in outcome &&
        outcome.userId === c.var.session.user.id
      ) {
        try {
          await settleLeftMember(c, outcome.organizationId, c.var.session.user.id);
        } catch {
          c.var.log.error("workspace.member_erasure_failed");
        }
      }
      if (current && path && ssoCallback(path)) {
        const state = await ensureAccountSecurity(c.env.DB, current.user.id);
        // An epoch change during the callback cannot be adopted by an old ceremony.
        if (!state.credential_pending && state.changed_at < startedAt) {
          const proof = await capturePrimaryEvidence(
            c.env.DB,
            current.user.id,
            "sso",
            securityGeneration(c.env),
          );
          await c.env.DB.prepare(
            "UPDATE account_session_protection SET epoch=?,primary_at=?,primary_kind='sso',factor_at=CASE WHEN epoch=? AND security_generation=? THEN factor_at ELSE NULL END,factor_generation=CASE WHEN epoch=? AND security_generation=? THEN factor_generation ELSE NULL END,recovery_until=CASE WHEN epoch=? AND security_generation=? THEN recovery_until ELSE NULL END WHERE session_id=? AND user_id=? AND security_generation=? AND EXISTS(SELECT 1 FROM account_security u JOIN account_security_environment e ON e.id='primary' WHERE u.user_id=? AND u.epoch=? AND u.changed_at<? AND u.credential_pending IS NULL AND u.operator_blocked=0 AND e.generation=?)",
          )
            .bind(
              proof.epoch,
              proof.at,
              proof.epoch,
              proof.generation,
              proof.epoch,
              proof.generation,
              proof.epoch,
              proof.generation,
              current.session.id,
              current.user.id,
              proof.generation,
              current.user.id,
              proof.epoch,
              startedAt,
              proof.generation,
            )
            .run();
        }
      }
    }),
    async createdSession(session: { id: string; userId: string }) {
      await recordCreatedSession(
        c.env.DB,
        session,
        securityGeneration(c.env),
        evidence.get(session.userId),
      );
    },
  };
}
// A web session lasts seven days (Better Auth's default). Web use renews it, and the
// cookie with it, once it has six days or less left; an agent renews only in the last
// day, so a person who opens the app keeps a browser cookie for the same session.
const AGENT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const AGENT_SESSION_RENEW_UNDER_MS = 24 * 60 * 60 * 1000;
// A session never outlives this, however active its agent: the person approves again.
const AGENT_SESSION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** A successful token refresh by an agent counts as use of the session it was approved
 * in, so an always-on agent is not disconnected a week after its person last opened the
 * app. Only a live session whose grant still has consent is renewed, and never past its
 * maximum age: an expired one stays expired, and Disconnect, sign-out, credential
 * changes and suspension still end it at once (ADR 0224). */
async function keepAgentSession(
  c: Context<AppEnv>,
  agent: { sessionId: string; userId: string; clientId: string },
) {
  await c.var.accountSecurityDB
    .prepare(
      `UPDATE session
       SET expires_at=min(${SECURITY_NOW_SQL}+?, created_at+?), updated_at=${SECURITY_NOW_SQL}
       WHERE id=? AND user_id=?
         AND expires_at>${SECURITY_NOW_SQL} AND expires_at<${SECURITY_NOW_SQL}+?
         AND expires_at<created_at+?
         AND EXISTS(SELECT 1 FROM oauth_consent WHERE user_id=session.user_id AND client_id=?)`,
    )
    .bind(
      AGENT_SESSION_TTL_MS,
      AGENT_SESSION_MAX_AGE_MS,
      agent.sessionId,
      agent.userId,
      AGENT_SESSION_RENEW_UNDER_MS,
      AGENT_SESSION_MAX_AGE_MS,
      agent.clientId,
    )
    .run();
}

export async function eligibleAgentSession(
  c: Context<AppEnv>,
  userId: string,
  sessionId: string | null | undefined,
) {
  if (!sessionId || (await accountSuspended(c.env.DB, userId))) return false;
  const row = await c.env.DB.prepare(
    "SELECT u.required,f.secret,s.expires_at,p.epoch,u.epoch AS current_epoch,p.security_generation,p.factor_generation,f.generation,e.generation AS environment_generation,f.security_generation AS factor_environment,p.factor_at,p.recovery_until,u.credential_pending,u.operator_blocked,u.factor_replacement_required FROM session s LEFT JOIN account_security u ON u.user_id=s.user_id LEFT JOIN account_factor f ON f.user_id=s.user_id LEFT JOIN account_session_protection p ON p.session_id=s.id AND p.user_id=s.user_id LEFT JOIN account_security_environment e ON e.id='primary' WHERE s.id=? AND s.user_id=?",
  )
    .bind(sessionId, userId)
    .first<Record<string, unknown>>();
  if (!row || Number(row.expires_at) <= Date.now() || row.factor_replacement_required !== 0)
    return false;
  // An account without a factor connects agents like any other session (ADR 0171).
  if (row.required === 0 && row.operator_blocked === 0 && !row.secret) return true;
  await validateFactorKey(c.env, typeof row.secret === "string" ? row.secret : null);
  const generation = securityGeneration(c.env);
  return Boolean(
    generation &&
    row.factor_at &&
    row.secret &&
    !row.recovery_until &&
    !row.credential_pending &&
    !row.operator_blocked &&
    row.epoch === row.current_epoch &&
    row.factor_generation === row.generation &&
    row.security_generation === generation &&
    row.factor_environment === generation &&
    row.environment_generation === generation,
  );
}

export async function agentSecurityBinding(
  c: Context<AppEnv>,
  userId: string,
  sessionId: string | undefined,
) {
  if (!(await eligibleAgentSession(c, userId, sessionId)))
    throw new APIError("UNAUTHORIZED", {
      code: "INVALID_GRANT",
      message: "Reconnect this agent after account protection.",
    });
  const row = await c.env.DB.prepare("SELECT epoch FROM account_security WHERE user_id=?")
    .bind(userId)
    .first<{ epoch: number }>();
  const factor = await c.env.DB.prepare("SELECT generation FROM account_factor WHERE user_id=?")
    .bind(userId)
    .first<{ generation: number }>();
  return { epoch: row?.epoch ?? 0, factorGeneration: factor?.generation ?? 0 };
}
