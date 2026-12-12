import {
  bindings,
  defineConfig,
  defineContainer,
  exports as workerExports,
  triggers,
} from "cf/config";
import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };
import product from "./product.json" with { type: "json" };
import { factoryPreview } from "./scripts/preview-config.mjs";

const environments = ["development", "production"] as const;
type Environment = (typeof environments)[number];
const rateLimitNamespaces = {
  development: { auth: "1001", telemetry: "1002" },
  // Distinct candidates: recheck account bindings before production deployment.
  production: { auth: "2026102703", telemetry: "2026102704" },
} as const satisfies Record<Environment, { auth: string; telemetry: string }>;

function isEnvironment(value: string): value is Environment {
  return (environments as readonly string[]).includes(value);
}

export default defineConfig(({ mode }) => {
  const environment = mode ?? "development";
  if (!isEnvironment(environment)) {
    throw new Error(`Unknown environment: ${environment}`);
  }
  const preview = factoryPreview(environment);
  // `npm run deploy:*` refuses to deploy until the environment's url and
  // d1DatabaseId are set (scripts/preflight.mjs); builds work without them.
  const settings: {
    url: string;
    /** Former hosts kept attached only to redirect to `url` (ADR 0258). */
    redirectHosts?: string[];
    serviceMode?: string;
    d1DatabaseId: string;
    /** AI Gateway id for Workers AI; created with logs and cache off (ADR 0160). */
    aiGateway?: string;
    /** Workers AI model for AI chat; absent keeps chat off (ADR 0182). */
    chat?: { model: string };
    email: { provider: string; from: string; recipients?: string | string[] };
    billing: { polarServer: string; products: Record<string, string> };
    auth?: {
      trustedOrigins: string[];
      publicSignupEnabled?: boolean;
      publicMailDomain?: string;
      operatorMailbox?: string;
      /** WebAuthn relying-party ID when it is not the url's host (ADR 0258). */
      passkeyRpId?: string;
      turnstile?: { siteKey: string };
    };
    legal?: { effectiveDate?: string };
    notion?: { enabled: boolean };
    domainServices: { accountId: string; purchaseEnabled: boolean; productId: string };
    mailSetup?: { zoneId: string; domains: string[] };
    /** Encrypts stored mail files with the `MAIL_OBJECT_KEY` ring; absent keeps them as they are (ADR 0151). */
    mailObjectEncryption?: string;
    /** VAPID public key for new-mail notifications; absent keeps them off (ADR 0223). */
    webPush?: { publicKey: string };
  } = product.environments[environment];
  if (
    settings.mailObjectEncryption !== undefined &&
    settings.mailObjectEncryption !== "lenient" &&
    settings.mailObjectEncryption !== "strict"
  ) {
    throw new Error(`${environment} mailObjectEncryption must be "lenient" or "strict".`);
  }
  // Hosted sending names its recipients: "any", or the only addresses it may reach.
  const recipients = settings.email.recipients;
  if (
    settings.email.provider === "cloudflare" &&
    recipients !== "any" &&
    !(Array.isArray(recipients) && recipients.length > 0)
  ) {
    throw new Error(`Set email.recipients for ${environment}: "any" or the allowed addresses.`);
  }
  // RFC 2142 abuse@/postmaster@ must reach the operator before strangers can sign up (ADR 0156).
  if (
    environment !== "development" &&
    settings.auth?.publicSignupEnabled === true &&
    !settings.auth.operatorMailbox?.trim()
  ) {
    throw new Error(`Set auth.operatorMailbox for ${environment} before enabling public signup.`);
  }
  // Turnstile guards signup, verification resend and reset requests (ADR 0155).
  // Cloudflare's test keys pass on any hostname, so only development may use them.
  const turnstileSiteKey = preview ? "" : (settings.auth?.turnstile?.siteKey.trim() ?? "");
  if (environment !== "development" && /^[123]x0+[A-F]{2}$/.test(turnstileSiteKey)) {
    throw new Error(`Use a real Turnstile site key for ${environment}; test keys always pass.`);
  }
  if (
    environment !== "development" &&
    settings.auth?.publicSignupEnabled === true &&
    !turnstileSiteKey
  ) {
    throw new Error(`Public signup on ${environment} requires auth.turnstile.siteKey.`);
  }
  // Web Push (ADR 0223): browsers subscribe with this key, an uncompressed P-256
  // point in base64url. Its private half is the WEB_PUSH_PRIVATE_KEY secret.
  const webPushPublicKey = settings.webPush?.publicKey.trim() ?? "";
  if (settings.webPush && !/^B[A-Za-z0-9_-]{86}$/.test(webPushPublicKey)) {
    throw new Error(`webPush.publicKey for ${environment} must be a base64url P-256 public key.`);
  }
  // A hosted origin off workers.dev is served as a Worker Custom Domain, and that
  // origin is then the only one the Worker serves (ADR 0159).
  const host = settings.url ? new URL(settings.url).hostname : "";
  const customDomain = host && !host.endsWith(".workers.dev") ? host : "";
  // Former hosts stay attached as Custom Domains so every request on them can be
  // redirected to `url` (ADR 0258). Mail for those domains is Email Routing, not
  // these HTTP domains.
  const redirectHosts = settings.redirectHosts ?? [];
  for (const name of redirectHosts) {
    if (!customDomain || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(name) || name === customDomain) {
      throw new Error(`${environment} redirectHosts must be other host names beside a custom url.`);
    }
  }
  // Passkeys may stay on a former site through WebAuthn related origins. That
  // site must be served by this Worker (its /.well-known/webauthn lists `url`).
  const passkeyRpId = settings.auth?.passkeyRpId?.trim() ?? "";
  if (
    passkeyRpId &&
    passkeyRpId !== customDomain &&
    !customDomain.endsWith(`.${passkeyRpId}`) &&
    !redirectHosts.includes(passkeyRpId)
  ) {
    throw new Error(
      `${environment} auth.passkeyRpId must be the url's host, a parent of it or one of redirectHosts.`,
    );
  }
  const billingEnabled =
    Object.values(settings.billing.products).some(Boolean) ||
    settings.domainServices.purchaseEnabled;
  const mailJobsQueue = `${product.name}-mail-jobs-${environment}`;
  const mailJobsDeadLetterQueue = `${product.name}-mail-jobs-dlq-${environment}`;
  const metadataContainer = preview
    ? undefined
    : defineContainer({
        name: `${product.name}-metadata-${environment}`,
        schedulingPolicy: "durable-object",
        images: { base: { dockerfile: "./src/egress/Dockerfile", buildContext: "." } },
        ssh: { enabled: false },
      });
  const metadataExport = workerExports.durableObject({
    storage: "sqlite",
    ...(metadataContainer ? { container: metadataContainer } : {}),
  });
  return {
    containers: metadataContainer ? [metadataContainer] : [],
    worker: {
      name: `${product.name}-${environment}`,
      ...(customDomain
        ? { domains: [customDomain, ...redirectHosts], workersDev: false, previewUrls: false }
        : {}),
      compatibilityDate: "2026-09-30",
      compatibilityFlags: ["nodejs_compat", "enable_request_signal", "enable_ctx_exports"],
      entrypoint,
      // MailLive: per-workspace live mail signals over hibernating WebSockets (ADR 0216).
      exports: {
        MetadataEgress: metadataExport,
        MailLive: workerExports.durableObject({ storage: "sqlite" }),
      },
      assets: {
        notFoundHandling: "single-page-application",
        // Built environments run "/" through the Worker, which answers with the
        // prerendered landing page: index.html is the app shell every other path falls
        // back to (src/worker/landing.ts). The development server does not prerender,
        // and the document policy would block Vite's client there.
        runWorkerFirst: [
          ...(environment === "development" ? [] : ["/"]),
          "/api/*",
          "/healthz",
          "/.well-known/*",
        ],
      },
      env: {
        ASSETS: bindings.assets(),
        PRODUCT_NAME: bindings.text(product.name),
        MAIL_DOMAIN: bindings.text(product.mailDomain),
        WORKSPACE_OWNER_EMAIL: bindings.text(product.workspaceOwnerEmail),
        ...(settings.mailSetup
          ? {
              MAIL_SETUP_ZONE_ID: bindings.text(settings.mailSetup.zoneId),
              MAIL_SETUP_DOMAINS: bindings.json(settings.mailSetup.domains),
              MAIL_SETUP_READ_TOKEN: bindings.secret(),
            }
          : {}),
        PUBLIC_SIGNUP_ENABLED: bindings.text(
          String(
            (environment === "development" && process.env.SENLO_PUBLIC_SIGNUP_PREVIEW === "1") ||
              settings.auth?.publicSignupEnabled === true,
          ),
        ),
        PUBLIC_MAIL_DOMAIN: bindings.text(
          environment === "development" && process.env.SENLO_PUBLIC_SIGNUP_PREVIEW === "1"
            ? "senlo.test"
            : (settings.auth?.publicMailDomain ?? ""),
        ),
        OPERATOR_MAILBOX: bindings.text(settings.auth?.operatorMailbox ?? ""),
        // The policy pages' effective date is the terms version accounts accept (ADR 0153).
        TERMS_VERSION: bindings.text(settings.legal?.effectiveDate ?? ""),
        TURNSTILE_SITE_KEY: bindings.text(turnstileSiteKey),
        // Development falls back to Cloudflare's always-pass test secret.
        ...(turnstileSiteKey ? { TURNSTILE_SECRET_KEY: bindings.secret() } : {}),
        // The friends code public signup requires (ADR 0172). Hosted signup admits no
        // stranger without it; development falls back to a local-only code.
        ...(!preview &&
        (environment === "development" || settings.auth?.publicSignupEnabled === true)
          ? { SIGNUP_INVITE_CODE: bindings.secret() }
          : {}),
        CF_ACCOUNT_ID: bindings.text(settings.domainServices.accountId),
        DOMAIN_PURCHASE_ENABLED: bindings.text(String(settings.domainServices.purchaseEnabled)),
        POLAR_DOMAIN_PRODUCT_ID: bindings.text(settings.domainServices.productId),
        ...(settings.domainServices.accountId ? { CF_REGISTRAR_TOKEN: bindings.secret() } : {}),
        // The ring must be in offline custody and uploaded before this is set (ADR 0151).
        ...(settings.mailObjectEncryption
          ? {
              MAIL_OBJECT_KEY: bindings.secret(),
              MAIL_OBJECT_ENCRYPTION: bindings.text(settings.mailObjectEncryption),
            }
          : {}),
        ...(settings.domainServices.purchaseEnabled
          ? { POLAR_DOMAIN_WEBHOOK_SECRET: bindings.secret() }
          : {}),
        ...(environment !== "development" && settings.aiGateway
          ? { AI: bindings.ai(), AI_GATEWAY_ID: bindings.text(settings.aiGateway ?? "") }
          : {}),
        // New-mail notifications stay off unless an environment names its public key
        // (ADR 0223). Development generates a local pair and records instead of sending.
        ...(webPushPublicKey
          ? {
              WEB_PUSH_PUBLIC_KEY: bindings.text(webPushPublicKey),
              WEB_PUSH_PRIVATE_KEY: bindings.secret(),
            }
          : {}),
        // AI chat stays off unless an environment names its model (ADR 0182).
        // Development can answer locally without a model.
        CHAT_MODEL: bindings.text(
          environment === "development"
            ? process.env.SENLO_CAPTURED_CHAT === "1"
              ? "captured"
              : ""
            : (settings.chat?.model ?? ""),
        ),
        SSO_TRUSTED_ORIGINS: bindings.text(settings.auth?.trustedOrigins.join(",") ?? ""),
        PRODUCT_DISPLAY_NAME: bindings.text(product.displayName),
        // The Expo app's URL scheme; Better Auth trusts `<scheme>://` origins.
        MOBILE_APP_SCHEME: bindings.text(product.mobile.scheme),
        APP_ENV: bindings.text(environment),
        FACTORY_PREVIEW: bindings.text(preview ? "1" : ""),
        NOTION_PROVIDER_MODE: bindings.text(
          environment === "development" && process.env.SENLO_CAPTURED_NOTION === "1"
            ? "captured"
            : "notion",
        ),
        ...(settings.notion?.enabled
          ? {
              NOTION_CLIENT_ID: bindings.secret(),
              NOTION_CLIENT_SECRET: bindings.secret(),
              NOTION_TOKEN_KEY: bindings.secret(),
            }
          : {}),
        // A fresh restore target must explicitly select recovery before starting.
        SERVICE_MODE: bindings.text(settings.serviceMode ?? "live"),
        APP_URL: bindings.text(settings.url),
        ...(redirectHosts.length ? { REDIRECT_HOSTS: bindings.text(redirectHosts.join(",")) } : {}),
        ...(passkeyRpId ? { PASSKEY_RP_ID: bindings.text(passkeyRpId) } : {}),
        DB: bindings.d1({
          name: `${product.name}-${environment}`,
          ...(settings.d1DatabaseId ? { id: settings.d1DatabaseId } : {}),
        }),
        MAIL_FILES: bindings.r2({
          name: `${product.name}-attachments-${environment}`,
          dev: { remote: false },
        }),
        // Erasure journal (ADR 0157): a separate bucket so a D1 restore cannot
        // rewind it. Hosted buckets need a 42-day lifecycle rule
        // (docs/operations/hosted-backups.md#provision-once-per-environment).
        ERASURE_JOURNAL: bindings.r2({
          name: `${product.name}-erasure-journal-${environment}`,
          dev: { remote: false },
        }),
        BETTER_AUTH_SECRET: bindings.secret(),
        AUTH_SECURITY_GENERATION: bindings.secret(),
        ACCOUNT_FACTOR_KEY: bindings.secret(),
        // Email: see docs/email.md. Development writes to the local dev mailbox.
        EMAIL_PROVIDER: bindings.text(settings.email.provider),
        EMAIL_FROM: bindings.text(settings.email.from),
        ...(settings.email.provider === "cloudflare"
          ? {
              // One address uses the binding's single-destination form.
              EMAIL: !Array.isArray(recipients)
                ? bindings.sendEmail()
                : recipients.length === 1
                  ? bindings.sendEmail({ destinationAddress: recipients[0]! })
                  : bindings.sendEmail({ allowedDestinationAddresses: recipients }),
            }
          : {}),
        ...(settings.email.provider === "resend" ? { RESEND_API_KEY: bindings.secret() } : {}),
        // Billing: see docs/payments.md. Off until a Polar product ID is set.
        POLAR_SERVER: bindings.text(settings.billing.polarServer),
        POLAR_PRODUCTS: bindings.json(settings.billing.products),
        ...(billingEnabled
          ? { POLAR_ACCESS_TOKEN: bindings.secret(), POLAR_WEBHOOK_SECRET: bindings.secret() }
          : {}),
        // Arrival post-processing and forward dispatch (ADR 0166). Create both
        // queues before deploying: docs/cloudflare.md#queues.
        MAIL_JOBS: bindings.queue({ name: mailJobsQueue }),
        // Cached mail renders are reused only within one deployed version.
        CF_VERSION_METADATA: bindings.versionMetadata(),
        // Namespace IDs are account-unique integers you choose; see docs/observability.md.
        AUTH_RATE_LIMITER: bindings.rateLimit({
          namespace: rateLimitNamespaces[environment].auth,
          simple: { limit: 20, period: 60 },
        }),
        TELEMETRY_RATE_LIMITER: bindings.rateLimit({
          namespace: rateLimitNamespaces[environment].telemetry,
          simple: { limit: 30, period: 60 },
        }),
      },
      // Nightly reconciliation/cleanup, a bounded minute forwarding drain that
      // backs up the mail job queue, an hourly self-check, and that queue's
      // consumer and dead letters.
      triggers: [
        triggers.queue({
          name: mailJobsQueue,
          deadLetterQueue: mailJobsDeadLetterQueue,
          maxBatchSize: 5,
          maxBatchTimeout: 2,
          maxRetries: 3,
          retryDelay: 30,
          maxConcurrency: 5,
        }),
        triggers.queue({ name: mailJobsDeadLetterQueue, maxBatchSize: 10, maxRetries: 3 }),
        triggers.scheduled({ schedule: "17 3 * * *" }),
        triggers.scheduled({ schedule: "* * * * *" }),
        // Hourly health self-check; must match HEALTH_CRON (ADR 0168).
        triggers.scheduled({ schedule: "7 * * * *" }),
      ],
      observability: {
        enabled: true,
        // Auth flows put tokens in query strings (verification, reset, OAuth).
        redactQueryString: true,
        // Invocation logs record email envelopes (mailFrom/rcptTo); the app's own
        // redacted http.request and mail.inbound events replace them (ADR 0129).
        logs: { enabled: true, invocationLogs: false, persist: true },
        // Automatic spans record subrequest URLs, which can carry addresses.
        // No spans until they can be scrubbed.
        traces: { enabled: false, headSamplingRate: 0, persist: false },
        issues: { enabled: true },
      },
    },
  };
});
