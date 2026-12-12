import type { Hono } from "hono";
import {
  requestInvoicePreview,
  getInvoicePreview,
} from "../../core/contracts/mail-extraction-preview.ts";
import type { AppEnv } from "../env.ts";
import { requestSavedInvoicePreview, readSavedInvoicePreview } from "../mail-extraction-preview.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  rateLimit,
  sessionUser,
} from "../middleware/session.ts";
import { withPrivateAdminResponseAuthority } from "../private-admin-response.ts";
import { handle } from "./handle.ts";

export function mailExtractionPreviewRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership, requireAdmin] as const,
    messages = {
      entry: "Refresh before testing the rule.",
      changed: "Preview authority changed. Refresh before testing again.",
    };
  handle(
    app,
    requestInvoicePreview,
    ...guards,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-forwarding"),
    async (c, { params, body }) => ({
      preview: await withPrivateAdminResponseAuthority(
        c,
        () =>
          requestSavedInvoicePreview(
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
  handle(app, getInvoicePreview, ...guards, async (c, { params, query }) => ({
    preview: await withPrivateAdminResponseAuthority(
      c,
      () => readSavedInvoicePreview(c.env, c.var.membership.organizationId, params.id, query),
      messages,
    ),
  }));
}
