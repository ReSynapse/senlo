import { erasureEntry, memberRoleChanged, recordProviderErasure } from "./erasure-journal.ts";
import { forgetPolarCustomers } from "./billing/customer-erasure.ts";
import { deleteWorkspace, removeWorkspaceMember } from "./workspace-erasure.ts";
// The minimal entry leaves out Kysely; the Drizzle adapter does not need it.
import {
  accountAuthPolicy,
  protectionCookiePlugin,
  eligibleAgentSession,
  agentSecurityBinding,
} from "./account-security-auth.ts";
import {
  beginCredentialCreation,
  finishCredentialCreation,
  securityGeneration,
  initializeNewAccountSecurity,
} from "./account-security.ts";
import type { Context } from "hono";
import type { AppEnv } from "./env.ts";
import { betterAuth } from "better-auth/minimal";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt } from "better-auth/plugins/jwt";
import type { sso as ssoPlugin } from "@better-auth/sso";
import type { metadataDiscovery } from "./cimd.ts";
import { mcp } from "@better-auth/mcp";
import { rememberResourceSeed } from "./auth-resource-seed.ts";
import { AGENT_SCOPES } from "../core/contracts/agents.ts";
import { ensureMailbox } from "./mail-service.ts";
import { organization } from "better-auth/plugins/organization";
import { expo } from "@better-auth/expo";
import { APIError } from "better-auth/api";
import { and, asc, count, eq, gt, sql } from "drizzle-orm";
import type { Database } from "./db/client.ts";
import * as schema from "./db/schema/index.ts";
import type { EmailSender, OutgoingEmail } from "./email/index.ts";
import * as templates from "./email/templates.ts";
import { resetPasswordLink } from "./auth-links.ts";
import { consentDetailsPlugin } from "./oauth-consent.ts";
import { recordTermsAcceptance } from "./terms.ts";
import { humanCheckPlugin, type HumanCheckSettings } from "./human-check.ts";
import { signupProof } from "./signup-proof.ts";
import {
  INVITE_CODE_REFUSED,
  reserveSignupAddress,
  signupAdmissionPlugin,
} from "./signup-admission.ts";
import {
  ACCOUNT_SUSPENDED,
  accountSuspended,
  SENDING_STOPPED,
  sendingStopped,
} from "./operator-restrictions.ts";
import { outboundFailureFields } from "./outbound.ts";
import { createLogger, errorSummary, messageShape, type Logger } from "./observability/log.ts";
import { jwksLibraryFailure } from "./signing-keys.ts";

export interface AuthConfig {
  requestContext?: Context<AppEnv>;
  appName: string;
  clientDiscovery?: ReturnType<typeof metadataDiscovery>;
  mailDomain?: string;
  publicSignup?: boolean;
  publicMailDomain?: string;
  workspaceOwnerEmail?: string;
  /** Published terms version; email sign-up records the accepted version (ADR 0153). */
  termsVersion?: string | null;
  /** Explicit test opt-in to ownerless open hosted signup; fails closed otherwise. */
  openRegistration?: boolean;
  /** Open disposable local accounts, never hosted registration. */
  localPreview?: boolean;
  /** Whether new workspace invitations may be created; refused when absent (ADR 0203). */
  invitations?: boolean;
  /** Public origin of this environment, e.g. https://app.example.com. */
  baseURL: string;
  secret: string;
  /** Turnstile on anonymous requests that email a typed address; off when absent. */
  humanCheck?: HumanCheckSettings | null;
  /** Native app scheme; email links may return only to its exact account screens. */
  mobileAppScheme?: string;
  /** Extra origins allowed to call auth endpoints, e.g. an Expo dev scheme. */
  trustedOrigins?: string[];
  email?: EmailSender;
  /** Keeps work alive after the response (`ctx.waitUntil` on Workers). */
  waitUntil?: (task: Promise<unknown>) => void;
  log?: Logger;
  /** The SSO plugin factory from `loadSso()`, given only for `ssoRequest` paths. */
  sso?: typeof ssoPlugin;
}

/** SSO endpoints and the OAuth callbacks the SSO plugin's after-hook watches. SAML and
 * xmldom are a large share of the Worker bundle, so only these requests load them. */
export function ssoRequest(path: string) {
  return /^\/api\/auth\/(?:sso\/|sign-in\/sso$|callback\/)/.test(path);
}
export const loadSso = () => import("@better-auth/sso").then((module) => module.sso);

const INVITATION_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Invitations one person may send per 24 hours, across organizations. */
const DAILY_INVITATION_QUOTA = 50;
/** Organizations one person may create or join (personal workspace included). */
const ORGANIZATION_LIMIT = 10;

/**
 * Every user gets a personal organization, so organization-scoped features
 * work from the first sign-in. Called after sign-up and, as a repair path,
 * whenever a session starts for a user with no membership.
 */
async function ensurePersonalOrganization(db: Database, user: { id: string; name: string }) {
  const [existing] = await db
    .select({ organizationId: schema.member.organizationId })
    .from(schema.member)
    .where(eq(schema.member.userId, user.id))
    .orderBy(asc(schema.member.createdAt))
    .limit(1);
  if (existing) return existing.organizationId;
  return createPersonalOrganization(db, user);
}

/** A new private workspace owned by this user. */
export async function createPersonalOrganization(db: Database, user: { id: string; name: string }) {
  const organizationId = crypto.randomUUID();
  const now = new Date();
  await db.batch([
    db.insert(schema.organization).values({
      id: organizationId,
      name: `${user.name || "My"}'s workspace`.slice(0, 100),
      // Unique per creation: a user can end up with no membership while an
      // earlier personal workspace still exists (left it, transferred it).
      slug: `personal-${crypto.randomUUID()}`,
      createdAt: now,
    }),
    db.insert(schema.member).values({
      id: crypto.randomUUID(),
      organizationId,
      userId: user.id,
      role: "owner",
      createdAt: now,
    }),
  ]);
  return organizationId;
}

export function createAuth(db: Database, config: AuthConfig) {
  const log = config.log ?? createLogger();
  const workspaceOwner = config.workspaceOwnerEmail?.trim().toLowerCase();
  // Hosted registration fails closed: a missing owner address no longer opens
  // signup. Only public signup or the explicit test opt-in admit strangers.
  const privateWorkspace =
    !config.localPreview && (Boolean(workspaceOwner) || !config.openRegistration);

  /** In a private installation only workspaces the configured owner belongs to may
   * bring in new people, and only through one of their current owners/admins. */
  async function ownerSponsored(organizationId: string, inviterId: string) {
    if (!workspaceOwner) return false;
    const [inviter] = await db
      .select({ role: schema.member.role })
      .from(schema.member)
      .where(
        and(eq(schema.member.organizationId, organizationId), eq(schema.member.userId, inviterId)),
      )
      .limit(1);
    if (
      !inviter?.role
        .split(",")
        .map((role) => role.trim())
        .some((role) => role === "owner" || role === "admin")
    )
      return false;
    const [owner] = await db
      .select({ id: schema.member.id })
      .from(schema.member)
      .innerJoin(schema.user, eq(schema.user.id, schema.member.userId))
      .where(
        and(
          eq(schema.member.organizationId, organizationId),
          sql`lower(${schema.user.email})=${workspaceOwner}`,
        ),
      )
      .limit(1);
    return Boolean(owner);
  }

  // Mail goes out in the background: awaiting it would make the response time
  // reveal whether an address has an account (reset password), and a slow
  // provider would stall sign-up. Failures are logged at error level.
  function send(message: OutgoingEmail) {
    const provider = config.email?.provider ?? "none";
    const task = (config.email?.send(message) ?? Promise.reject(new Error("No email sender.")))
      .then(() => log.info("email.sent", { template: message.template, provider }))
      .catch((error: unknown) =>
        log.error("email.failed", {
          template: message.template,
          provider,
          ...outboundFailureFields(error),
        }),
      );
    config.waitUntil?.(task);
  }

  /** Better Auth's reset updates the credential by filter: its hooks see only the
   * new hash before the write and nothing after it. The hash names the row. */
  let updatedPassword: string | undefined;
  async function notifyCredentialMutation(account: {
    userId?: string;
    providerId?: string;
    password?: string | null;
  }) {
    const c = config.requestContext,
      password = account.password ?? updatedPassword;
    if (
      !c ||
      (account.providerId !== undefined && account.providerId !== "credential") ||
      !password ||
      !/^\/api\/auth\/(?:reset-password|set-password)$/.test(c.req.path)
    )
      return;
    const committed = await c.var.accountSecurityDB
      .prepare(
        "SELECT a.user_id,s.epoch FROM account a JOIN account_security s ON s.user_id=a.user_id WHERE a.provider_id='credential' AND a.password=? AND s.credential_pending IS NULL AND (?2 IS NULL OR a.user_id=?2)",
      )
      .bind(password, account.userId ?? null)
      .first<{ user_id: string; epoch: number }>();
    if (committed) {
      // The notice also says how many passkeys still sign in (ADR 0234).
      await c.var.accountSecurityNotice("password_changed", committed.user_id, committed.epoch);
      await recordProviderErasure(
        c,
        erasureEntry("password_changed", { userId: committed.user_id }),
      );
    }
  }
  async function assertOrganizationDeletionAllowed(organizationId: string, userId?: string) {
    if (userId) {
      const [membership] = await db
        .select({ role: schema.member.role })
        .from(schema.member)
        .where(
          and(eq(schema.member.organizationId, organizationId), eq(schema.member.userId, userId)),
        )
        .limit(1);
      // Preserve the provider's ownership errors without exposing another workspace's plan.
      if (
        !membership?.role
          .split(",")
          .map((role) => role.trim())
          .includes("owner")
      )
        return;
    }
    // A stopped workspace's mailboxes and address stay put until the operator lifts the
    // stop; deleting it would free the address for a fresh, unstopped workspace (ADR 0154).
    if (
      config.requestContext &&
      (await sendingStopped(config.requestContext.var.accountSecurityDB, organizationId))
    )
      throw new APIError("FORBIDDEN", {
        code: "SENDING_STOPPED",
        message: "Sending is stopped for this workspace, so it can't be deleted. Contact support.",
      });
    const [account] = await db
      .select({ plan: schema.billingAccount.plan })
      .from(schema.billingAccount)
      .where(eq(schema.billingAccount.organizationId, organizationId))
      .limit(1);
    if (account && account.plan !== "free")
      throw new APIError("BAD_REQUEST", {
        message: "Cancel the subscription in the billing portal before deleting this organization.",
      });
  }
  const requireEmailVerification =
    privateWorkspace || Boolean(config.publicSignup && !config.localPreview);
  // Verification proves the mailbox, not the password (ADR 0195).
  const proof = config.requestContext
    ? signupProof(config.requestContext, { requireVerification: requireEmailVerification })
    : undefined;
  const freshUserEmails = new Set<string>();
  const protection = config.requestContext
    ? accountAuthPolicy(config.requestContext, {
        // Better Auth clears active selection before its organization deletion hook.
        // Refuse a known paid workspace before that first mutation, then recheck in the hook.
        beforeOrganizationDeletion: assertOrganizationDeletionAllowed,
      })
    : undefined;
  return betterAuth({
    appName: config.appName,
    baseURL: config.baseURL,
    secret: config.secret,
    trustedOrigins: [config.baseURL, ...(config.trustedOrigins ?? [])],
    database: drizzleAdapter(db, { provider: "sqlite", schema }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 10,
      maxPasswordLength: 128,
      // Private hosted workspaces require verified identity before any session.
      // Local preview retains disposable account creation with captured mail.
      requireEmailVerification,
      revokeSessionsOnPasswordReset: true,
      // Better Auth answers generically and runs this in the background, so the
      // response says nothing about the existing account.
      async onExistingUserSignUp({ user }, request) {
        await proof
          ?.replaceUnverified({
            user,
            request,
            appName: config.appName,
            baseURL: config.baseURL,
            secret: config.secret,
            termsVersion: config.termsVersion,
            send: (url) => send(templates.verifyEmail(config.appName, user.email, url)),
          })
          .catch((error: unknown) => log.error("signup.replace_failed", errorSummary(error)));
      },
      async sendResetPassword({ user, url, token }) {
        // Better Auth's own link carries the token in a logged URL path.
        const link = resetPasswordLink(token, new URL(url).searchParams.get("callbackURL"), {
          baseURL: config.baseURL,
          mobileAppScheme: config.mobileAppScheme,
          development: Boolean(config.localPreview),
        });
        send(templates.resetPassword(config.appName, user.email, link));
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: true,
      async sendVerificationEmail({ user, url }) {
        send(templates.verifyEmail(config.appName, user.email, url));
      },
    },
    // Reset tokens, OAuth state and other identifiers are stored as SHA-256 digests.
    verification: { storeIdentifier: "hashed" },
    // SSO access/refresh tokens are encrypted with the auth secret; id tokens are
    // verified during the callback and dropped by the account hooks below.
    account: { encryptOAuthTokens: true },
    session: {
      // Every private request reads the authoritative session; cached cookies
      // cannot preserve authority after credential or factor revocation.
      cookieCache: { enabled: false },
    },
    ...(protection ? { hooks: { before: protection.before, after: protection.after } } : {}),
    databaseHooks: {
      account: {
        create: {
          async before(account) {
            if (config.requestContext && account.providerId === "credential" && account.password) {
              const row = await config.requestContext.env.DB.prepare(
                "SELECT email FROM user WHERE id=?",
              )
                .bind(account.userId)
                .first<{ email: string }>();
              if (row && freshUserEmails.has(row.email.toLowerCase()))
                await initializeNewAccountSecurity(
                  config.requestContext.var.accountSecurityDB,
                  account.userId,
                );
              await beginCredentialCreation(
                config.requestContext.env.DB,
                account.userId,
                account.password,
              );
            }
            if (account.idToken) return { data: { ...account, idToken: null } };
          },
          async after(account, context) {
            if (config.requestContext && account.providerId === "credential" && account.password) {
              await finishCredentialCreation(
                config.requestContext.var.accountSecurityDB,
                account.userId,
                account.password,
              );
              if (context?.path === "/sign-up/email")
                await proof?.record(account.userId, account.password);
            }
            await notifyCredentialMutation(account);
          },
        },
        update: {
          async before(account) {
            if (typeof account.password === "string") updatedPassword = account.password;
            if (account.idToken) return { data: { ...account, idToken: null } };
          },
          async after(account) {
            await notifyCredentialMutation(account);
          },
        },
      },
      user: {
        create: {
          async before(user, context) {
            freshUserEmails.add(user.email.toLowerCase());
            if (
              config.publicSignup &&
              user.email.toLowerCase().split("@")[1] === config.publicMailDomain
            )
              throw new APIError("FORBIDDEN", {
                message: "Use an existing recovery email address.",
              });
            if (workspaceOwner && user.email.toLowerCase() === workspaceOwner) return;
            if (config.publicSignup) {
              // `signupAdmissionPlugin` checked the friends code before the handler ran (ADR 0172).
              if (config.requestContext?.var.signupAdmission) return;
              // Email signup that bypassed it creates no account.
              if (context?.path === "/sign-up/email")
                throw new APIError("FORBIDDEN", {
                  code: "INVITE_CODE_INVALID",
                  message: INVITE_CODE_REFUSED,
                });
              // Any other path (SSO, …) skips the code and Turnstile, so it admits only
              // what a private workspace admits below (ADR 0196).
            } else if (!privateWorkspace) return;
            const pending = await db
              .select({
                organizationId: schema.invitation.organizationId,
                inviterId: schema.invitation.inviterId,
              })
              .from(schema.invitation)
              .where(
                and(
                  eq(schema.invitation.email, user.email.toLowerCase()),
                  eq(schema.invitation.status, "pending"),
                  gt(schema.invitation.expiresAt, new Date()),
                ),
              )
              .limit(20);
            let invited = false;
            for (const row of pending)
              if (await ownerSponsored(row.organizationId, row.inviterId)) {
                invited = true;
                break;
              }
            // An address given on an owner workspace's domain admits its holder too (ADR 0190).
            if (!invited) {
              const grants = await db
                .select({
                  organizationId: schema.addressGrant.organizationId,
                  inviterId: schema.addressGrant.inviterId,
                })
                .from(schema.addressGrant)
                .where(
                  and(
                    eq(schema.addressGrant.email, user.email.toLowerCase()),
                    eq(schema.addressGrant.state, "pending"),
                    gt(schema.addressGrant.expiresAt, Date.now()),
                  ),
                )
                .limit(20);
              for (const row of grants)
                if (row.inviterId && (await ownerSponsored(row.organizationId, row.inviterId))) {
                  invited = true;
                  break;
                }
            }
            if (!invited)
              throw new APIError("FORBIDDEN", {
                message:
                  "This workspace is invitation only. Ask an administrator for an invitation.",
              });
          },
          async after(user, context) {
            if (config.requestContext)
              await initializeNewAccountSecurity(config.requestContext.env.DB, user.id);
            // `signUpTerms` refused any other version before Better Auth ran. A lost write
            // leaves no row, so the account meets the acceptance gate before private data.
            const body: unknown = context?.body;
            if (
              config.requestContext &&
              config.termsVersion &&
              context?.path === "/sign-up/email" &&
              body &&
              typeof body === "object" &&
              "termsVersion" in body &&
              body.termsVersion === config.termsVersion
            )
              await recordTermsAcceptance(
                config.requestContext.var.accountSecurityDB,
                user.id,
                config.termsVersion,
              ).run();
            // The admitted address name belongs to this account from now on; the
            // first visit to the app creates the mailbox with it (ADR 0172).
            const reserved = config.requestContext?.var.signupAdmission?.address;
            if (config.requestContext && config.publicSignup && reserved)
              await reserveSignupAddress(
                config.requestContext.var.accountSecurityDB,
                reserved,
                user.id,
              );
            const orgId = await ensurePersonalOrganization(db, user);
            if (config.publicSignup && user.email.toLowerCase() !== workspaceOwner) return;
            await ensureMailbox(db, orgId, user, config.mailDomain || "example.org", {
              ownerEmail: workspaceOwner,
              localPreview: config.localPreview,
            });
          },
        },
      },
      session: {
        create: {
          async after(session) {
            // A suspension that commits between the check below and this insert
            // missed this session in its revocation; end it before it is returned.
            if (
              config.requestContext &&
              (await accountSuspended(config.requestContext.var.accountSecurityDB, session.userId))
            ) {
              await config.requestContext.var.accountSecurityDB
                .prepare("DELETE FROM session WHERE id=? AND user_id=?")
                .bind(session.id, session.userId)
                .run();
              throw new APIError("FORBIDDEN", {
                code: "ACCOUNT_SUSPENDED",
                message: ACCOUNT_SUSPENDED,
              });
            }
            await protection?.createdSession(session);
          },
          // New sessions start in the user's first organization. The plugin's
          // setActive endpoint switches it later and checks membership.
          async before(session) {
            // Every sign-in path creates a session here: password, SSO and verification.
            if (
              config.requestContext &&
              (await accountSuspended(config.requestContext.var.accountSecurityDB, session.userId))
            )
              throw new APIError("FORBIDDEN", {
                code: "ACCOUNT_SUSPENDED",
                message: ACCOUNT_SUSPENDED,
              });
            const [owner] = await db
              .select({
                id: schema.user.id,
                name: schema.user.name,
                email: schema.user.email,
              })
              .from(schema.user)
              .where(eq(schema.user.id, session.userId))
              .limit(1);
            if (!owner) return;
            if (config.requestContext && freshUserEmails.has(owner.email.toLowerCase()))
              await initializeNewAccountSecurity(
                config.requestContext.var.accountSecurityDB,
                owner.id,
              );
            const activeOrganizationId = await ensurePersonalOrganization(db, owner);
            return { data: { ...session, activeOrganizationId } };
          },
        },
      },
    },
    advanced: {
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
      // Joins read a session with its user in one statement instead of two.
      // The schema check runs per auth instance, so per request; `db:drift`
      // checks the generated schema against the migrations instead.
      database: { generateId: () => crypto.randomUUID(), joins: true, validateSchema: false },
      ...(config.waitUntil ? { backgroundTasks: { handler: config.waitUntil } } : {}),
    },
    // Abuse limits run in front of the handler on the Workers Rate Limiting
    // binding; Better Auth's in-memory limiter is per isolate on Workers.
    rateLimit: { enabled: false },
    telemetry: { enabled: false },
    plugins: [
      // First, so it sees the exact request the app admitted (human-check.ts).
      ...(config.humanCheck
        ? [
            humanCheckPlugin(config.humanCheck, {
              nativeScheme: config.mobileAppScheme,
              onRefusal: (outcome) => config.requestContext?.var.event.set({ humanCheck: outcome }),
            }),
          ]
        : []),
      // After the human check: the friends code and address name (ADR 0172).
      ...(config.requestContext ? [signupAdmissionPlugin(config.requestContext)] : []),
      ...(proof ? [proof.plugin] : []),
      ...(config.requestContext
        ? [
            protectionCookiePlugin(
              config.requestContext.env.DB,
              securityGeneration(config.requestContext.env),
            ),
          ]
        : []),
      // Lets the Expo app (apps/mobile) sign in: it sends its scheme as the
      // origin and stores the session cookie in SecureStore. Its after-hook,
      // which copied a new session cookie into custom-scheme verification
      // redirects (?cookie=…), is removed: the app refreshes its own session.
      { ...expo(), hooks: undefined },
      // Loaded only for the requests it serves (`ssoRequest`); everything else in
      // this configuration, hooks and logger included, is the same for both.
      ...(config.sso
        ? [
            config.sso({
              domainVerification: { enabled: true },
              // Registering a provider lets its IdP mint accounts. Only the verified
              // installation owner may register one (ADR 0196); nobody else, and no one
              // when no owner is configured.
              providersLimit: (user) =>
                workspaceOwner && user.emailVerified && user.email.toLowerCase() === workspaceOwner
                  ? 10
                  : 0,
            }),
          ]
        : []),
      consentDetailsPlugin(db),
      // Signs MCP access tokens. Nothing reads the `set-auth-jwt` header, and
      // emitting it costs a JWKS read and a signature on every session lookup.
      jwt({ disableSettingJwtHeader: true }),
      rememberResourceSeed(
        mcp({
          storeTokens: "hashed",
          loginPage: "/sign-in",
          consentPage: "/consent",
          resource: `${config.baseURL}/api/mcp`,
          scopes: AGENT_SCOPES,
          extensions: [
            {
              clientDiscovery: config.clientDiscovery,
              claims: {
                async accessToken({ user, client, sessionId }) {
                  if (
                    config.requestContext &&
                    user &&
                    !(await eligibleAgentSession(config.requestContext, user.id, sessionId))
                  )
                    throw new APIError("UNAUTHORIZED", {
                      code: "INVALID_GRANT",
                      message: "Reconnect this agent after account protection.",
                    });
                  if (!user) return {};
                  const binding = config.requestContext
                    ? await agentSecurityBinding(config.requestContext, user.id, sessionId)
                    : { epoch: 0, factorGeneration: 0 };
                  const [grant] = await db
                    .select({ id: schema.oauthConsent.id })
                    .from(schema.oauthConsent)
                    .where(
                      and(
                        eq(schema.oauthConsent.userId, user.id),
                        eq(schema.oauthConsent.clientId, client.clientId),
                      ),
                    )
                    .limit(1);
                  return {
                    "https://senlo.me/consent": grant?.id ?? null,
                    "https://senlo.me/session": sessionId ?? null,
                    "https://senlo.me/security-generation": config.requestContext
                      ? securityGeneration(config.requestContext.env)
                      : null,
                    "https://senlo.me/security-epoch": binding.epoch,
                    "https://senlo.me/factor-generation": binding.factorGeneration,
                  };
                },
              },
            },
          ],
          grantTypes: ["authorization_code", "refresh_token"],
          resourcePrivileges: async () => false,
          clientPrivileges: async () => false,
          accessTokenExpiresIn: 300,
          allowDynamicClientRegistration: true,
          allowUnauthenticatedClientRegistration: true,
        }),
        config.requestContext?.var.accountSecurityDB,
      ),
      organization({
        invitationExpiresIn: INVITATION_TTL_SECONDS,
        cancelPendingInvitationsOnReInvite: true,
        // Explicit: only the owner of the invited address may accept. (Better
        // Auth also infers this from the custom generateId above, by accident.)
        requireEmailVerificationOnInvitation: true,
        organizationLimit: ORGANIZATION_LIMIT,
        organizationHooks: {
          // Invitation mail goes to any address with the inviter's chosen names
          // in it, so unverified or high-volume senders are refused.
          async beforeCreateInvitation({ invitation, inviter }) {
            // Hidden beta surface: the API path is closed too, so invitation mail
            // cannot carry chosen names to any address (ADR 0203).
            if (!config.invitations)
              throw new APIError("FORBIDDEN", {
                code: "INVITATIONS_UNAVAILABLE",
                message: "Invitations are not available yet.",
              });
            if (!inviter.emailVerified) {
              throw new APIError("FORBIDDEN", {
                message: "Confirm your email address before inviting teammates.",
              });
            }
            // Signup re-checks this; refusing here avoids mailing a link that cannot work.
            // With public signup the same sponsor applies: the link stands in for the code.
            if (privateWorkspace || config.publicSignup) {
              const [existing] = await db
                .select({ id: schema.user.id })
                .from(schema.user)
                .where(sql`lower(${schema.user.email})=${invitation.email.toLowerCase()}`)
                .limit(1);
              if (!existing && !(await ownerSponsored(invitation.organizationId, inviter.id)))
                throw new APIError("FORBIDDEN", {
                  code: "INVITATION_REQUIRES_OWNER_WORKSPACE",
                  message:
                    "New people can join only through a workspace the installation owner belongs to. Ask the owner to invite them.",
                });
            }
            // Invitation mail carries the workspace's chosen names to any address.
            if (
              config.requestContext &&
              (await sendingStopped(
                config.requestContext.var.accountSecurityDB,
                invitation.organizationId,
              ))
            )
              throw new APIError("FORBIDDEN", {
                code: "SENDING_STOPPED",
                message: SENDING_STOPPED,
              });
            const [sent] = await db
              .select({ value: count() })
              .from(schema.invitation)
              .where(
                and(
                  eq(schema.invitation.inviterId, inviter.id),
                  gt(schema.invitation.createdAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
                ),
              );
            if ((sent?.value ?? 0) >= DAILY_INVITATION_QUOTA) {
              throw new APIError("TOO_MANY_REQUESTS", {
                message: "Daily invitation limit reached. Try again tomorrow.",
              });
            }
          },
          // Deleting the organization would orphan a subscription Polar keeps
          // charging, with no portal left to cancel it from.
          // The deletion, its journal row and its files' retirement commit in
          // one batch here; Better Auth's own deletes then find nothing (ADR 0217).
          async beforeDeleteOrganization({ organization: org }) {
            await assertOrganizationDeletionAllowed(org.id);
            if (config.requestContext) await deleteWorkspace(config.requestContext, org.id);
          },
          // Likewise the member, their own Drive files and the journal row
          // (ADR 0200). Leaving is settled in the after hook.
          async beforeRemoveMember({ member }) {
            if (config.requestContext)
              await removeWorkspaceMember(
                config.requestContext,
                member.organizationId,
                member.userId,
              );
          },
          // Better Auth commits these; journal them so a restore cannot hand
          // access back (ADR 0200).
          async afterUpdateMemberRole({ member }) {
            const entry = memberRoleChanged(member.organizationId, member.userId, member.role);
            if (!entry) log.error("erasure.journal_failed", { erasureKind: "member_role_changed" });
            else if (config.requestContext)
              await recordProviderErasure(config.requestContext, entry);
          },
          async afterCancelInvitation({ invitation }) {
            if (config.requestContext)
              await recordProviderErasure(
                config.requestContext,
                erasureEntry("invitation_canceled", {
                  organizationId: invitation.organizationId,
                  subjects: [invitation.id],
                }),
              );
          },
          // The deletion and its journal row committed in the before hook.
          async afterDeleteOrganization({ organization: org }) {
            if (config.requestContext) await forgetPolarCustomers(config.requestContext, [org.id]);
          },
        },
        async sendInvitationEmail(data) {
          // The invite-member hook already refused; a stop landing since then still wins.
          if (
            config.requestContext &&
            (await sendingStopped(
              config.requestContext.var.accountSecurityDB,
              data.organization.id,
            ))
          ) {
            log.warn("email.withheld", { template: "invitation", reason: "sending_stopped" });
            return;
          }
          const url = `${config.baseURL}/accept-invitation/${encodeURIComponent(data.id)}`;
          send(
            templates.invitation(config.appName, data.email, url, {
              organization: data.organization.name,
              inviter: data.inviter.user.name || "A teammate",
              role: data.role,
            }),
          );
        },
      }),
    ],
    onAPIError: {
      // Without this hook, Better Auth's router prints every APIError message
      // (including expected 401/403/429 answers) through its default console
      // logger, which bypasses redaction and opens a Workers Issue per denial.
      // The http.request wide event already records 4xx outcomes.
      onError(error) {
        if (error instanceof APIError) {
          if (error.statusCode >= 500) log.error("auth.internal", { source: "better-auth", error });
          return;
        }
        log.error("auth.internal", { source: "better-auth", error });
        // Thrown APIErrors become the response; anything else would be printed
        // raw by better-call (Drizzle params included) before a bare 500.
        throw new APIError("INTERNAL_SERVER_ERROR", { message: "Something went wrong." });
      },
    },
    logger: {
      level: "warn",
      log(level, message, ...args: unknown[]) {
        // Messages interpolate values (SSO domains, rejected redirect URLs and
        // origins); keep only their wording. The underlying error, passed as an
        // extra argument, is logged as its class and status.
        const error = args.find((arg) => arg instanceof Error);
        const text = String(message);
        const jwks = jwksLibraryFailure(text);
        // Better Auth's JWKS fetch throws "Jwks failed: <status text>". A failed
        // self-request often has no status text, so the line is "Jwks failed: "
        // or "Jwks failed: <none>" and names neither the URL nor the status.
        if (jwks) {
          log.error("auth.jwks_unavailable", {
            source: "better-auth",
            job: "auth.jwks",
            reason: jwks.reason,
            ...(jwks.httpStatus !== undefined ? { httpStatus: jwks.httpStatus } : {}),
            ...(error ? errorSummary(error) : {}),
          });
          return;
        }
        const fields = {
          source: "better-auth",
          message: messageShape(text),
          ...(error ? errorSummary(error) : {}),
        };
        if (level === "error") log.error("auth.internal", fields);
        else if (level === "warn") log.warn("auth.internal", fields);
        else log.debug("auth.internal", fields);
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
export type AuthSession = NonNullable<Awaited<ReturnType<Auth["api"]["getSession"]>>> & {
  session: { activeOrganizationId?: string | null };
};
