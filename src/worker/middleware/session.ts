import {
  securityD1,
  securityObjectStore,
  createSecurityScope,
  assertSecurityDispatch,
  sensitiveSecurityRequest,
  type SecurityWriteScope,
} from "../account-security-guard.ts";
import { publicMailDomain, publicSignupEnabled } from "../public-mail.ts";
import { humanCheckSettings } from "../human-check.ts";
import { assureActor, securityActor, SuspendedSessionError } from "../account-security.ts";
import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { HTTPException } from "hono/http-exception";
import { metadataDiscovery, metadataTransport, type MetadataTransport } from "../cimd.ts";
import { createAuth, loadSso, ssoRequest, type AuthSession } from "../auth.ts";
import { BETA_SURFACES } from "../../core/product-surfaces.ts";
import { and, eq } from "drizzle-orm";
import { createDb } from "../db/client.ts";
import { member } from "../db/schema/index.ts";
import { createEmailSender, type EmailSender } from "../email/index.ts";
import type { AppEnv } from "../env.ts";
import { errorBody } from "../observability/middleware.ts";
import { assertLiveService } from "../recovery-mode.ts";
import { termsRequirement, termsVersion, TERMS_REQUIRED } from "../terms.ts";

/** Per-request database and auth instances, plus the session if one exists. */
export interface ServicesOptions {
  trustedOrigins?: string[];
  metadataFetch?: (env: AppEnv["Bindings"]) => MetadataTransport;
  /** Replaces the environment's email sender, e.g. to capture mail in tests. */
  email?: (env: AppEnv["Bindings"]) => EmailSender;
}

function waitUntilFor(c: Context<AppEnv>): ((task: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    return (task) => ctx.waitUntil(task);
  } catch {
    // No ExecutionContext outside the Workers runtime (unit tests).
    return undefined;
  }
}

export function services(options: ServicesOptions = {}): MiddlewareHandler<AppEnv> {
  // Auth is per request; keep bounded metadata governors/validators per DB+origin.
  // Separate apps/environments and test factories never share client trust state.
  const discoveryByDatabase = new WeakMap<
    D1Database,
    Map<string, ReturnType<typeof metadataDiscovery>>
  >();
  return async (c, next) => {
    assertLiveService(c.env);
    // Hosted environments must pin their public origin: auth cookies, CSRF
    // origin checks and email links are built from it.
    if (!c.env.APP_URL && c.env.APP_ENV !== "development") {
      throw new Error("APP_URL is not configured for this environment.");
    }
    // Without a secret Better Auth falls back to a public default (it only
    // refuses when NODE_ENV is "production", which Workers never set), and
    // anyone could forge session cookies. Fail closed instead.
    if ((c.env.BETTER_AUTH_SECRET ?? "").length < 32) {
      throw new Error("BETTER_AUTH_SECRET is missing or shorter than 32 characters.");
    }
    const origin = c.env.APP_URL || new URL(c.req.url).origin;
    let clientDiscovery: ReturnType<typeof metadataDiscovery> | undefined;
    const factoryPreview = c.env.APP_ENV === "development" && c.env.FACTORY_PREVIEW === "1";
    if (!factoryPreview && (c.env.CIMD_EGRESS || options.metadataFetch)) {
      let discoveries = discoveryByDatabase.get(c.env.DB);
      if (!discoveries) {
        discoveries = new Map();
        discoveryByDatabase.set(c.env.DB, discoveries);
      }
      clientDiscovery = discoveries.get(origin);
      if (!clientDiscovery) {
        const env = c.env,
          transport = options.metadataFetch?.(env) ?? metadataTransport(env);
        clientDiscovery = metadataDiscovery((input, init) => {
          assertLiveService(env);
          return transport(input, init);
        });
        discoveries.set(origin, clientDiscovery);
      }
    }
    let securityScope: SecurityWriteScope | null = null;
    c.set("securityWriteScope", null);
    c.set("securitySessionRotated", false);
    c.set("setSecurityWriteScope", (scope) => {
      securityScope = scope;
      c.set("securityWriteScope", scope);
    });
    const rawSecurityDB = c.env.DB,
      rawAI = c.env.AI;
    c.set("accountSecurityDB", rawSecurityDB);
    c.env = {
      ...c.env,
      DB: securityD1(rawSecurityDB, () => securityScope),
      securityDispatch: () => assertSecurityDispatch(c),
      ...(c.env.MAIL_FILES
        ? {
            MAIL_FILES: securityObjectStore(c.env.MAIL_FILES, () => assertSecurityDispatch(c)),
          }
        : {}),
      ...(rawAI
        ? {
            AI: {
              run: new Proxy(rawAI.run, {
                async apply(target, _receiver, args) {
                  await assertSecurityDispatch(c);
                  return Reflect.apply(target, rawAI, args);
                },
              }),
            },
          }
        : {}),
    };
    const db = createDb(c.env.DB);
    const env = c.env,
      sender = options.email?.(env) ?? createEmailSender(env),
      email: EmailSender = {
        provider: sender.provider,
        send(message) {
          assertLiveService(env);
          return assertSecurityDispatch(c).then(() => sender.send(message));
        },
      };
    const noticeEnv = {
      ...c.env,
      DB: rawSecurityDB,
      securityDispatch: undefined,
    };
    c.set("accountSecurityNotice", async (action, userId, epoch, key) => {
      try {
        const recipient = await rawSecurityDB
          .prepare(
            "SELECT u.email,(SELECT count(*) FROM account_passkey WHERE user_id=u.id) AS passkeys FROM user u JOIN account_security s ON s.user_id=u.id WHERE u.id=? AND s.epoch=? AND s.credential_pending IS NULL",
          )
          .bind(userId, epoch)
          .first<{ email: string; passkeys: number }>();
        if (!recipient) return;
        // A key notice names the key and the time; never an ID, key or challenge.
        const plain = (text: string) =>
          [...text]
            .map((char) => (char < " " || char === "\u007f" || '"<>&'.includes(char) ? " " : char))
            .join("")
            .slice(0, 60);
        const named = key
          ? ` Key: "${plain(key.name)}", ${new Date(key.at).toISOString().slice(0, 16).replace("T", " ")} UTC.`
          : "";
        // A password or session change keeps passkeys: say how many still sign in.
        const kept =
          (action === "password_changed" || action === "sessions_revoked") && recipient.passkeys > 0
            ? ` This account has ${recipient.passkeys} ${recipient.passkeys === 1 ? "passkey or security key" : "passkeys and security keys"} that still sign in. Review them in Account security and remove any you do not recognise.`
            : "";
        const labels = {
          factor_enrolled: "Your sign-in protection was set up or replaced.",
          factor_recovery:
            "An offline recovery code was used. Account access remains restricted until you replace the authenticator.",
          recovery_codes_regenerated:
            "Your offline recovery codes were replaced. Earlier codes no longer work.",
          password_changed: "Your password changed and your sessions were revoked.",
          sessions_revoked: "An account session was revoked.",
          passkey_added: "A passkey or security key was added to your account.",
          passkey_removed:
            "A passkey or security key was removed from your account and other sessions were signed out.",
        };
        const noticeSender = options.email?.(noticeEnv) ?? createEmailSender(noticeEnv);
        await noticeSender.send({
          to: recipient.email,
          subject: `${c.env.PRODUCT_DISPLAY_NAME}: account security changed`,
          text:
            labels[action] +
            named +
            kept +
            " If you did not do this, contact your account operator.",
          html: `<p>${labels[action]}${named}${kept}</p><p>If you did not do this, contact your account operator.</p>`,
          template: "account-security-change",
        });
      } catch {
        c.var.log.warn("security.notice_delivery_failed", {
          securityAction: action,
          delivery: "failed",
        });
      }
    });
    c.set("db", db);
    c.set("email", email);
    c.set(
      "auth",
      createAuth(db, {
        requestContext: c,
        clientDiscovery,
        mailDomain: c.env.MAIL_DOMAIN,
        publicSignup: publicSignupEnabled(c.env),
        publicMailDomain: publicMailDomain(c.env),
        workspaceOwnerEmail: c.env.WORKSPACE_OWNER_EMAIL,
        termsVersion: termsVersion(c.env),
        openRegistration: c.env.UNSAFE_OPEN_REGISTRATION === "true",
        localPreview: c.env.APP_ENV === "development",
        // Hosted builds accept invitations only once the surface is shown;
        // local development and test fixtures keep the hidden flows (ADR 0203).
        invitations:
          BETA_SURFACES.invitations ||
          c.env.APP_ENV === "development" ||
          c.env.APP_ENV === "staging",
        appName: c.env.PRODUCT_DISPLAY_NAME || c.env.PRODUCT_NAME,
        baseURL: c.env.APP_URL || new URL(c.req.url).origin,
        mobileAppScheme: c.env.MOBILE_APP_SCHEME,
        humanCheck: humanCheckSettings(c.env),
        secret: c.env.BETTER_AUTH_SECRET,
        trustedOrigins: [
          ...(options.trustedOrigins ?? []),
          ...(c.env.SSO_TRUSTED_ORIGINS?.split(",")
            .map((s) => s.trim())
            .filter(Boolean) ?? []),
          ...(c.env.MOBILE_APP_SCHEME ? [`${c.env.MOBILE_APP_SCHEME}://`] : []),
          // Expo Go uses exp:// URLs. The expo() plugin trusts them only when
          // NODE_ENV is "development", which Workers never set, so do it here.
          ...(c.env.APP_ENV === "development" ? ["exp://"] : []),
        ],
        email,
        waitUntil: waitUntilFor(c),
        log: c.var.log,
        sso: ssoRequest(c.req.path) ? await loadSso() : undefined,
      }),
    );
    await c.var.auth.$context;
    c.set("session", null);
    await next();
  };
}

/** Resolves the session from the request cookie; never from client-supplied IDs. */
export const loadSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  // A route behind requireAccountSession checks suspension in its security actor
  // read, which runs alongside the terms and member reads: one round trip less.
  // Until then the session is held back, so nothing on the route sees it.
  const screened = matchedRoutes(c).some(
    (route) => route.handler === requireSession || route.handler === requireAccountSession,
  );
  c.set("screenSessionInActorRead", screened);
  let read;
  try {
    read = await c.var.auth.api.getSession({
      headers: c.req.raw.headers,
      returnHeaders: true,
      query: { disableCookieCache: true },
    });
  } finally {
    c.set("screenSessionInActorRead", false);
  }
  const { headers, response: session } = read;
  // getSession returns null for a suspended account and ends its session, so one
  // that raced the suspension's revocation reads as signed out (ADR 0154).
  c.set("session", screened ? null : session);
  c.set("unscreenedSession", (screened && session) || undefined);
  c.set("sessionHeaders", headers);
  await next();
  // getSession re-signs the 5-minute cookie cache and extends the session
  // cookie; dropping those headers would send every later request to D1.
  if (!c.var.securitySessionRotated)
    for (const cookie of (c.var.sessionHeaders ?? headers).getSetCookie())
      c.header("Set-Cookie", cookie, { append: true });
};

/** A suspended account's session ends as a screened read would end it: Better Auth reads
 * it again with the suspension check, which deletes it and clears its cookie. */
async function refuseSuspended(c: Context<AppEnv>) {
  c.set("session", null);
  const { headers } = await c.var.auth.api.getSession({
    headers: c.req.raw.headers,
    returnHeaders: true,
    query: { disableCookieCache: true },
  });
  c.set("sessionHeaders", headers);
  return c.json(errorBody("unauthorized", "Sign in to continue.", c.var.requestId), 401);
}

/** A protected session that has not necessarily accepted the current terms. Only
 * account controls use it: accepting terms, sessions and account deletion. */
export const requireAccountSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const unscreened = c.var.unscreenedSession;
  if (unscreened) {
    c.set("unscreenedSession", undefined);
    c.set("session", unscreened);
  }
  if (!c.var.session) {
    return c.json(errorBody("unauthorized", "Sign in to continue.", c.var.requestId), 401);
  }
  let actor;
  try {
    actor = assureActor(await securityActor(c, { screen: Boolean(unscreened), admission: true }));
  } catch (error) {
    if (error instanceof SuspendedSessionError) return refuseSuspended(c);
    throw error;
  }
  if (!c.var.securityWriteScope) c.var.setSecurityWriteScope(await createSecurityScope(c, actor));
  if (c.req.method === "GET" && sensitiveSecurityRequest(c.req.method, new URL(c.req.url).pathname))
    await assertSecurityDispatch(c);
  await next();
};

/** Private data: a protected session whose account accepted the current terms (ADR 0153). */
export const requireSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  // The terms and membership reads only depend on the session, so they run
  // alongside the account checks instead of after them: each D1 read is a
  // round trip. Their results are still applied in order, after admission.
  const session = c.var.session ?? c.var.unscreenedSession ?? null;
  const terms = session
    ? termsRequirement(c.env, c.var.accountSecurityDB, session.user.id)
    : Promise.resolve(null);
  terms.catch(() => {});
  if (session) startMembershipRead(c, session);
  let admitted = false;
  const refused = await requireAccountSession(c, async () => {
    admitted = true;
  });
  if (!admitted) return refused ?? c.res;
  if (await terms) return c.json(errorBody("terms_required", TERMS_REQUIRED, c.var.requestId), 403);
  await next();
};

/** Fixed-window limit on the Workers Rate Limiting binding, keyed per client IP. */
export function rateLimit(
  pick: (env: AppEnv["Bindings"]) => RateLimit,
  bucket: string,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const ip = c.req.header("cf-connecting-ip") ?? "local";
    const { success } = await pick(c.env).limit({ key: `${bucket}:${ip}` });
    if (!success) {
      c.var.event.set({ rateLimited: bucket });
      // Every limiter binding uses a 60-second window (cloudflare.config.ts).
      c.header("Retry-After", "60");
      return c.json(errorBody("rate_limited", "Too many requests.", c.var.requestId), 429);
    }
    await next();
  };
}

/** The signed-in user for a handler behind `requireSession`. */
export function sessionUser(c: Context<AppEnv>) {
  const session = c.var.session;
  if (!session) throw new HTTPException(401, { message: "Sign in to continue." });
  return session.user;
}

function readMembershipRole(c: Context<AppEnv>, organizationId: string, userId: string) {
  return c.var.db
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, userId)))
    .limit(1)
    .then(([row]) => row?.role ?? null);
}

function startMembershipRead(c: Context<AppEnv>, session: AuthSession) {
  const organizationId = session.session.activeOrganizationId;
  if (!organizationId) return;
  const role = readMembershipRole(c, organizationId, session.user.id);
  role.catch(() => {});
  c.set("membershipRead", { organizationId, userId: session.user.id, role });
}

/**
 * Resolves the caller's membership in the session's active organization from
 * the member table on every request. The session only says which organization
 * is active; a member removed since the session started is rejected here.
 */
export const requireMembership: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = c.var.session;
  if (!session) {
    return c.json(errorBody("unauthorized", "Sign in to continue.", c.var.requestId), 401);
  }
  const organizationId = session.session.activeOrganizationId;
  // Reuse requireSession's read of this same request's member row; any other
  // organization or user reads it here.
  const started = c.var.membershipRead;
  const role = !organizationId
    ? null
    : started?.organizationId === organizationId && started.userId === session.user.id
      ? await started.role
      : await readMembershipRole(c, organizationId, session.user.id);
  if (!organizationId || role === null) {
    return c.json(
      errorBody("no_organization", "Choose an organization to continue.", c.var.requestId),
      403,
    );
  }
  c.set("membership", { organizationId, role });
  c.var.event.set({ organizationId });
  await next();
};

/** Owner/admin gate for billing and member management in the active organization. */
export const requireAdmin: MiddlewareHandler<AppEnv> = async (c, next) => {
  const role = c.var.membership?.role ?? "";
  if (!role.split(",").some((part) => part === "owner" || part === "admin")) {
    return c.json(
      errorBody("forbidden", "Only owners and admins can do this.", c.var.requestId),
      403,
    );
  }
  await next();
};
