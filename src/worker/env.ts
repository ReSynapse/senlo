import type { Auth, AuthSession } from "./auth.ts";
import type { Database } from "./db/client.ts";
import type { EmailSender } from "./email/index.ts";
import type { Logger, LogFields } from "./observability/log.ts";
import type { InvoiceExtractionRequest } from "./mail-extraction-provider.ts";

/**
 * The bindings the app reads. `Env` (generated from cloudflare.config.ts by
 * `npm run typecheck`) satisfies it; tests construct it directly.
 */
export interface AppBindings {
  /** Recovery blocks all API/ingress/maintenance/provider effects; invalid values fail closed. */
  SERVICE_MODE?: string;
  /** Request-local server hook, never a client-selected binding. */
  securityDispatch?: () => Promise<void>;
  /** External activation generation; never copied from the recovery archive. */
  AUTH_SECURITY_GENERATION?: string;
  /** Independent stable factor encryption key, separate from generation. */
  ACCOUNT_FACTOR_KEY?: string;
  /** Notion is optional; no account is contacted until an authorized action. */
  NOTION_CLIENT_ID?: string;
  NOTION_CLIENT_SECRET?: string;
  NOTION_TOKEN_KEY?: string;
  /** Key ring wrapping workspace data keys for stored files (ADR 0151). */
  MAIL_OBJECT_KEY?: string;
  /** `lenient` (default) reads legacy plaintext files; `strict` refuses them. */
  MAIL_OBJECT_ENCRYPTION?: string;
  /** Captured is an explicit local-development preview only. */
  NOTION_PROVIDER_MODE?: string;
  CIMD_EGRESS?: DurableObjectNamespace;
  /** Docker-free local development only; never accepted as a hosted mode. */
  FACTORY_PREVIEW?: string;
  /** Per-workspace live mail signals (ADR 0207); absent in Node tests. */
  MAIL_LIVE?: DurableObjectNamespace;
  MAIL_DOMAIN?: string;
  PUBLIC_SIGNUP_ENABLED?: string;
  PUBLIC_MAIL_DOMAIN?: string;
  /** Existing operator mailbox receiving platform abuse@/postmaster@ (ADR 0156). */
  OPERATOR_MAILBOX?: string;
  /** Published terms version (product.json `legal.effectiveDate`); empty requires none (ADR 0153). */
  TERMS_VERSION?: string;
  /** Turnstile on signup, verification resend and reset requests (ADR 0155). */
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** Friends code public signup requires (ADR 0172). Hosted signup admits no stranger without it. */
  SIGNUP_INVITE_CODE?: string;
  /** Restricts hosted registration and bootstraps this business mailbox once. */
  WORKSPACE_OWNER_EMAIL?: string;
  /** "true" admits any hosted signup without an owner. Tests only; never deployed. */
  UNSAFE_OPEN_REGISTRATION?: string;
  CF_ACCOUNT_ID?: string;
  CF_REGISTRAR_TOKEN?: string;
  /** Read-only external-mail inspection; exact existing parent zone and one child. */
  MAIL_SETUP_ZONE_ID?: string;
  MAIL_SETUP_DOMAINS?: string[];
  MAIL_SETUP_READ_TOKEN?: string;
  DOMAIN_PURCHASE_ENABLED?: string;
  POLAR_DOMAIN_PRODUCT_ID?: string;
  POLAR_DOMAIN_WEBHOOK_SECRET?: string;
  /** This deployment's version; cached mail renders are only reused within one. Absent in tests. */
  CF_VERSION_METADATA?: { id: string; tag?: string; timestamp?: string };
  /** Producer for arrival post-processing and forward dispatch (ADR 0166). Absent in tests. */
  MAIL_JOBS?: Queue<import("./mail-jobs.ts").MailJob>;
  /** Web Push signing key pair (ADR 0223): the public key comes from product.json
   * `webPush.publicKey`, the private key is a Worker secret declared with it.
   * Without both, hosted notifications stay off. */
  WEB_PUSH_PUBLIC_KEY?: string;
  WEB_PUSH_PRIVATE_KEY?: string;
  /** Server hook that replaces the outbound push request. Tests only, never a binding. */
  pushTransport?: import("./push.ts").PushTransport;
  /** AI Gateway every Workers AI call goes through; empty calls Workers AI directly. */
  AI_GATEWAY_ID?: string;
  /** Workers AI model answering AI chat; empty turns chat off (ADR 0182).
   * `captured` answers locally in development without calling a model. */
  CHAT_MODEL?: string;
  AI?: {
    run(
      model: "@cf/cloudflare/clairic",
      input:
        | InvoiceExtractionRequest
        | import("./mail-details-provider.ts").DetailsExtractionRequest,
      options?: import("./ai-gateway.ts").AiRunOptions,
    ): Promise<unknown>;
    run(
      model: string,
      input: {
        model: string;
        state: unknown;
        questions: Record<
          string,
          {
            type: "choice";
            instructions: string;
            criteria: Record<string, string>;
          }
        >;
      },
      options?: import("./ai-gateway.ts").AiRunOptions,
    ): Promise<{
      answers?: Record<
        string,
        {
          choice?: string;
          probabilities?: Record<string, number>;
          confidence?: number;
        }
      >;
    }>;
    /** Chat models answer `messages`; the reply and usage shape is checked by the caller. */
    run(
      model: string,
      input: { messages: { role: string; content: string }[]; max_tokens: number },
      options?: import("./ai-gateway.ts").AiRunOptions,
    ): Promise<unknown>;
  };
  SSO_TRUSTED_ORIGINS?: string;
  PRODUCT_NAME: string;
  /** Human-facing name used in emails and page titles. */
  PRODUCT_DISPLAY_NAME: string;
  /** Expo URL scheme (apps/mobile app.json); empty disables mobile origins. */
  MOBILE_APP_SCHEME?: string;
  APP_ENV: string;
  APP_URL: string;
  /** Former hosts that redirect to `APP_URL`, comma-separated (ADR 0258). */
  REDIRECT_HOSTS?: string;
  /** WebAuthn relying-party ID when it is not `APP_URL`'s host (ADR 0258). */
  PASSKEY_RP_ID?: string;
  DB: D1Database;
  /** The static asset server; serves the prerendered landing page for "/" (src/worker/landing.ts). */
  ASSETS?: Fetcher;
  MAIL_FILES?: R2Bucket;
  /** Identifier-only erasure journal, outside D1 so a restore cannot rewind it (ADR 0157). */
  ERASURE_JOURNAL?: R2Bucket;
  BETTER_AUTH_SECRET: string;
  AUTH_RATE_LIMITER: RateLimit;
  TELEMETRY_RATE_LIMITER: RateLimit;
  /** "dev-mailbox" | "cloudflare" | "resend"; see src/worker/email. */
  EMAIL_PROVIDER?: string;
  EMAIL_FROM?: string;
  EMAIL?: SendEmail;
  RESEND_API_KEY?: string;
  /** "sandbox" | "production" */
  POLAR_SERVER?: string;
  /** Plan name → Polar product ID for this environment. */
  POLAR_PRODUCTS?: Record<string, string>;
  POLAR_ACCESS_TOKEN?: string;
  POLAR_WEBHOOK_SECRET?: string;
}

/** Fields accumulated during a request and emitted once as `http.request`. */
export interface RequestEvent {
  set(fields: LogFields): void;
}

export interface AppEnv {
  Bindings: AppBindings;
  Variables: {
    requestId: string;
    log: Logger;
    event: RequestEvent;
    db: Database;
    accountSecurityDB: D1Database;
    securityRequestBodyHash?: string;
    accountSecurityNotice: (
      action:
        | "factor_enrolled"
        | "factor_recovery"
        | "recovery_codes_regenerated"
        | "password_changed"
        | "sessions_revoked"
        | "passkey_added"
        | "passkey_removed",
      userId: string,
      epoch: number,
      /** The key a passkey notice is about: its name and when it changed. */
      key?: { name: string; at: number },
    ) => Promise<void>;
    securityWriteScope: import("./account-security-guard.ts").SecurityWriteScope | null;
    securitySessionRotated: boolean;
    setSecurityWriteScope: (
      scope: import("./account-security-guard.ts").SecurityWriteScope | null,
    ) => void;
    auth: Auth;
    /** Polar client factory; tests inject a fake through `createApp({ polar })`. */
    polar?: import("./routes/billing.ts").PolarFactory;
    session: AuthSession | null;
    /** True only while loadSession reads a session that requireAccountSession will
     * screen for suspension in its security actor read (ADR 0154). */
    screenSessionInActorRead?: boolean;
    /** That session, held back from `session` until requireAccountSession screens it,
     * so nothing on the route can use it unscreened. */
    unscreenedSession?: AuthSession;
    /** loadSession's session cookie headers, replaced when a refusal ends the session. */
    sessionHeaders?: Headers;
    email: EmailSender;
    /** Set by `signupAdmissionPlugin` for an admitted public signup; `address` is reserved on creation. */
    signupAdmission?: { address: string | null };
    /** Set by requireMembership: the caller's role in the active organization. */
    membership: { organizationId: string; role: string };
    /** Started by requireSession so the membership read overlaps the account checks. */
    membershipRead?: {
      organizationId: string;
      userId: string;
      role: Promise<string | null>;
    };
  };
}
