import { integrationLayoutRoutes } from "./routes/integration-layout.ts";
import { workspaceAiRoutes } from "./routes/workspace-ai.ts";
import { pushRoutes } from "./routes/push.ts";
import { calendarReminderRoutes } from "./routes/calendar-reminders.ts";
import { calendarInvitationRoutes } from "./routes/calendar-invitations.ts";
import { addressGrantRoutes } from "./routes/address-grants.ts";
import { changeProtectedPassword, securityActor, securityDigest } from "./account-security.ts";
import { sensitiveSecurityRequest } from "./account-security-guard.ts";
import { requireAccountSession } from "./middleware/session.ts";
import { signUpTerms } from "./terms.ts";
import { securityHeaders } from "./middleware/security-headers.ts";
import { movedHost, relatedOriginRoutes } from "./middleware/moved-host.ts";
import { landingRoutes } from "./landing.ts";
import { exemptSignedInResend, humanCheckSettings } from "./human-check.ts";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { accountSecurityRoutes } from "./routes/account-security.ts";
import { accountDeletionRoutes } from "./routes/account-deletion.ts";
import { dataExportRoutes } from "./routes/data-export.ts";
import { updateAccountName } from "../core/contracts/session.ts";
import { Hono } from "hono";
import type { AppEnv } from "./env.ts";
import { loadSession, rateLimit, services, type ServicesOptions } from "./middleware/session.ts";
import type { Logger } from "./observability/log.ts";
import { errorHandler, notFoundHandler, requestContext } from "./observability/middleware.ts";
import { billingRoutes, type PolarFactory } from "./routes/billing.ts";
import { devRoutes } from "./routes/dev.ts";
import { onboardingRoutes, registrationRoutes } from "./routes/onboarding.ts";
import { meRoutes } from "./routes/me.ts";
import { domainRoutes } from "./routes/domains.ts";
import type { MailSetupFactory } from "./mail-setup.ts";
import type { DomainFactory } from "./domains.ts";
import { mcpRoutes } from "./routes/mcp.ts";
import { agentRoutes } from "./routes/agents.ts";
import { attachmentRoutes } from "./routes/attachments.ts";
import { contactRoutes } from "./routes/contacts.ts";
import { driveRoutes } from "./routes/drive.ts";
import { chatRoutes } from "./routes/chat.ts";
import { mailRoutes } from "./routes/mail.ts";
import { mailLiveRoutes } from "./routes/mail-live.ts";
import { eventCreationRoutes } from "./routes/event-creations.ts";
import { mailSendRoutes } from "./routes/mail-send.ts";
import { mailSpamRoutes } from "./routes/mail-spam.ts";
import { mailRoutingRoutes } from "./routes/mail-routing.ts";
import { mailboxSettingsRoutes } from "./routes/mailbox-settings.ts";
import { mailTransferRoutes } from "./routes/mail-transfer.ts";
import { mailExportRoutes } from "./routes/mail-export.ts";
import { mailImportFileRoutes } from "./routes/mail-import-files.ts";
import { mailImportObjectRoutes } from "./routes/mail-import-objects.ts";
import { mailSourceImportRoutes } from "./routes/mail-source-import.ts";
import { importMappingReviewRoutes } from "./routes/import-mapping-review.ts";
import { importMappingDestinationRoutes } from "./routes/import-mapping-destinations.ts";
import { sourceMappingPublicationRoutes } from "./routes/source-mapping-publication.ts";
import { sourceMappingExecutionRoutes } from "./routes/source-mapping-execution.ts";
import { mailForwardingRoutes } from "./routes/mail-forwarding.ts";
import { mailFilterRoutes } from "./routes/mail-filters.ts";
import { calendarRoutes } from "./routes/calendars.ts";
import { mailInvoiceFactsRoutes } from "./routes/mail-invoice-facts.ts";
import { mailExtractionPreviewRoutes } from "./routes/mail-extraction-preview.ts";
import { forwardingContentRoutes } from "./routes/forwarding-content.ts";
import { tasksRoutes } from "./routes/tasks.ts";
import { notionRoutes } from "./routes/notion.ts";
import { notionCapturedRoutes } from "./routes/notion-captured.ts";
import type { NotionConnectionFactory } from "./notion-ports.ts";
import { telemetryRoutes } from "./routes/telemetry.ts";
import { assertLiveService, serviceMode } from "./recovery-mode.ts";

export interface AppOptions {
  notion?: NotionConnectionFactory;
  domains?: DomainFactory;
  mailSetup?: MailSetupFactory;
  metadataFetch?: ServicesOptions["metadataFetch"];
  /** Replaces the console logger, e.g. to capture records in tests. */
  log?: Logger;
  /** Extra origins Better Auth accepts, e.g. an Expo app scheme. */
  trustedOrigins?: string[];
  /** Replaces the email sender, e.g. to capture mail in tests. */
  email?: ServicesOptions["email"];
  /** Replaces the Polar client, e.g. with a fake in tests. */
  polar?: PolarFactory;
}

// Every auth POST is limited except these: credential checks, mail sends and
// plugin endpoints (2FA, magic links, invitations) are covered without listing
// them. Exempt only routes that neither check secrets nor send mail.
const AUTH_UNLIMITED_POSTS = new Set(["/api/auth/sign-out", "/api/auth/organization/set-active"]);

export function createApp(options: AppOptions = {}) {
  const app = new Hono<AppEnv>();
  app.use(requestContext({ log: options.log }));
  app.use(securityHeaders);
  // A former host answers every path with a redirect to APP_URL (ADR 0258).
  app.use(movedHost);
  relatedOriginRoutes(app);
  if (options.polar) {
    const polar = options.polar;
    app.use(async (c, next) => {
      c.set("polar", polar);
      await next();
    });
  }
  app.onError(errorHandler);
  app.notFound(notFoundHandler);

  // Auth initialization, session GETs and several ordinary reads can write.
  // Quarantine the entire API/discovery surface before services or factories.
  app.use(async (c, next) => {
    const path = c.req.path;
    if (
      path === "/api" ||
      path.startsWith("/api/") ||
      path === "/.well-known" ||
      path.startsWith("/.well-known/")
    ) {
      c.header("Cache-Control", "no-store");
      assertLiveService(c.env);
    }
    await next();
  });

  app.on(["GET", "HEAD"], "/healthz", (c) => {
    c.header("Cache-Control", "no-store");
    const mode = serviceMode(c.env);
    return c.json({
      status: mode === "recovery" ? "recovery" : "ok",
      environment: c.env.APP_ENV,
      serviceMode: mode,
    });
  });

  landingRoutes(app);

  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });
  registrationRoutes(app);
  app.use(
    "/api/*",
    services({
      trustedOrigins: options.trustedOrigins,
      email: options.email,
      metadataFetch: options.metadataFetch,
    }),
  );

  const authLimiter = rateLimit((env) => env.AUTH_RATE_LIMITER, "auth");
  app.on(["GET", "POST"], "/api/auth/*", async (c, next) => {
    if (c.req.method === "POST" && !AUTH_UNLIMITED_POSTS.has(c.req.path)) {
      return authLimiter(c, next);
    }
    await next();
  });
  // The expo() plugin's OAuth proxy redirects to any https URL it is given.
  // There are no social providers, so it stays closed (open redirect).
  app.get("/api/auth/expo-authorization-proxy", (c) => notFoundHandler(c));
  app.post("/api/auth/change-password", loadSession, async (c, next) => {
    if (!c.var.session) return c.var.auth.handler(c.req.raw);
    if (!(await securityActor(c)).mandatory) return next();
    if (!c.req.header("content-type")?.toLowerCase().startsWith("application/json"))
      throw new HTTPException(415, { message: "Send a JSON body." });
    const auth = await c.var.auth.$context,
      origin = c.req.header("origin");
    if (
      (origin && !auth.isTrustedOrigin(origin, { allowRelativePaths: false })) ||
      c.req.header("sec-fetch-site") === "cross-site"
    )
      throw new HTTPException(403, { message: "Untrusted request origin." });
    let admitted = false;
    const refused = await requireAccountSession(c, async () => {
      admitted = true;
    });
    if (!admitted) return refused ?? c.res;
    const parsed = z
      .object({
        currentPassword: z.string(),
        newPassword: z.string(),
        revokeOtherSessions: z.boolean().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      throw new HTTPException(422, {
        message: "Provide the current and new password.",
      });
    return c.json(await changeProtectedPassword(c, parsed.data));
  });
  app.post("/api/auth/sign-up/email", signUpTerms);
  // Better Auth's update-user also writes `image` and any additional fields. The
  // product edits only the name, bounded like sign-up (ADR 0188).
  app.post("/api/auth/update-user", loadSession, async (c, next) => {
    // Session and assurance refusals come first, as for change-password.
    if (!c.var.session) return next();
    let admitted = false;
    const refused = await requireAccountSession(c, async () => {
      admitted = true;
    });
    if (!admitted) return refused ?? c.res;
    const body: unknown = await c.req.raw
      .clone()
      .json()
      .catch(() => null);
    const parsed = updateAccountName.body.safeParse(body);
    // Better Auth stores the raw value, so it must already be trimmed.
    if (!parsed.success || parsed.data.name !== (body as { name: string }).name)
      throw new HTTPException(422, { message: "Enter a name of up to 100 characters." });
    return next();
  });
  // A signed-in resend can reach only the session's own address, so it needs no
  // human check (ADR 0155). The body is rewritten to that address: if the session
  // ends before Better Auth reads it, the anonymous branch still mails nobody else.
  app.post("/api/auth/send-verification-email", async (c, next) => {
    if (!humanCheckSettings(c.env) || !c.req.header("cookie")) return next();
    const session = await c.var.auth.api.getSession({
      headers: c.req.raw.headers,
      query: { disableCookieCache: true },
    });
    if (!session) return next();
    const body = (await c.req.raw
      .clone()
      .json()
      .catch(() => null)) as { callbackURL?: unknown } | null;
    const headers = new Headers(c.req.raw.headers);
    headers.delete("content-length");
    return c.var.auth.handler(
      exemptSignedInResend(
        new Request(c.req.url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            email: session.user.email,
            ...(typeof body?.callbackURL === "string" ? { callbackURL: body.callbackURL } : {}),
          }),
        }),
      ),
    );
  });
  app.on(["GET", "POST"], "/api/auth/*", async (c) => {
    if (
      c.req.header("cookie") &&
      sensitiveSecurityRequest(c.req.method, c.req.path) &&
      c.req.path !== "/api/auth/oauth2/token" &&
      !/^\/api\/auth\/sso\/(?:callback|saml2\/sp\/(?:acs|metadata|slo))/.test(c.req.path)
    )
      c.set(
        "securityRequestBodyHash",
        await securityDigest(new Uint8Array(await c.req.raw.clone().arrayBuffer())),
      );
    return c.var.auth.handler(c.req.raw);
  });

  app.use(
    "/.well-known/*",
    services({
      trustedOrigins: options.trustedOrigins,
      email: options.email,
      metadataFetch: options.metadataFetch,
    }),
  );
  app.get("/.well-known/*", (c) => c.var.auth.handler(c.req.raw));
  app.use("/api/*", loadSession);
  accountSecurityRoutes(app);
  accountDeletionRoutes(app);
  dataExportRoutes(app);
  meRoutes(app);
  onboardingRoutes(app);
  tasksRoutes(app);
  notionRoutes(app, options.notion);
  notionCapturedRoutes(app);
  // Before mailRoutes: `/api/mail/:id` would otherwise claim `/api/mail/live`.
  mailLiveRoutes(app);
  mailRoutes(app);
  eventCreationRoutes(app);
  mailSendRoutes(app);
  mailSpamRoutes(app);
  mailRoutingRoutes(app);
  mailboxSettingsRoutes(app);
  mailTransferRoutes(app);
  mailExportRoutes(app);
  mailImportFileRoutes(app);
  mailImportObjectRoutes(app);
  mailSourceImportRoutes(app);
  importMappingReviewRoutes(app);
  importMappingDestinationRoutes(app);
  sourceMappingPublicationRoutes(app);
  sourceMappingExecutionRoutes(app);
  mailForwardingRoutes(app);
  mailFilterRoutes(app);
  calendarRoutes(app);
  mailExtractionPreviewRoutes(app);
  mailInvoiceFactsRoutes(app);
  forwardingContentRoutes(app);
  attachmentRoutes(app);
  contactRoutes(app);
  driveRoutes(app);
  chatRoutes(app);
  agentRoutes(app);
  mcpRoutes(app);
  domainRoutes(app, options.domains, options.mailSetup);
  integrationLayoutRoutes(app);
  workspaceAiRoutes(app);
  pushRoutes(app);
  calendarReminderRoutes(app);
  calendarInvitationRoutes(app);
  addressGrantRoutes(app);
  telemetryRoutes(app);
  billingRoutes(app, options.polar);
  devRoutes(app);

  return app;
}
