import type { Hono } from "hono";
import * as contracts from "../../core/contracts/mail-export.ts";
import type { AppEnv } from "../env.ts";
import {
  requireAdmin,
  requireMembership,
  requireSession,
  rateLimit,
} from "../middleware/session.ts";
import * as exporter from "../mail-export.ts";
import * as v2 from "../mail-export-v2.ts";
import * as v2Contracts from "../../core/contracts/mail-export-v2.ts";
import { handle, type EndpointHandler } from "./handle.ts";
import type { Endpoint } from "../../core/api/endpoint.ts";
import { withMailExportResponseAuthority } from "../mail-export-security.ts";

function exportRead<E extends Endpoint>(
  app: Hono<AppEnv>,
  endpoint: E,
  handler: EndpointHandler<E>,
  limited = true,
) {
  const guards = [requireSession, requireMembership, requireAdmin] as const;
  const final: EndpointHandler<E> = (c, input) =>
    withMailExportResponseAuthority(c, async () => handler(c, input));
  // Preserve the published transport policy, including the v1 inventory's
  // existing absence of this limiter. This change only fences the response.
  if (!limited) handle(app, endpoint, ...guards, final);
  else
    handle(
      app,
      endpoint,
      ...guards,
      rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-export"),
      final,
    );
}

export function mailExportRoutes(app: Hono<AppEnv>) {
  exportRead(app, v2Contracts.listMailboxExportV2, async (c, { params, query }) =>
    v2.listExportV2(c.env, c.var.membership.organizationId, params.id, query.cursor),
  );
  exportRead(app, v2Contracts.describeExportV2, async (c, { params, query }) =>
    v2.describeV2(c.env, c.var.membership.organizationId, params.id, query.fingerprint),
  );
  exportRead(app, v2Contracts.listExportFilesV2, async (c, { params, query }) =>
    v2.filesV2(c.env, c.var.membership.organizationId, params.id, query.fingerprint, query.cursor),
  );
  exportRead(app, v2Contracts.readExportContentV2, async (c, { params, query }) =>
    v2.contentV2(
      c.env,
      c.var.membership.organizationId,
      params.id,
      query.fingerprint,
      params.role,
      query.start,
      query.end,
    ),
  );
  exportRead(app, v2Contracts.readExportFileV2, async (c, { params, query }) =>
    v2.fileV2(
      c.env,
      c.var.membership.organizationId,
      params.id,
      params.attachmentId,
      query.fingerprint,
      query.start,
      query.end,
    ),
  );
  exportRead(
    app,
    contracts.listMailboxExport,
    async (c, { params, query }) =>
      exporter.listExport(c.env, c.var.membership.organizationId, params.id, query.cursor),
    false,
  );
  exportRead(app, contracts.describeExportMessage, async (c, { params, query }) =>
    exporter.describeExport(c.env, c.var.membership.organizationId, params.id, query.fingerprint),
  );
  exportRead(app, contracts.downloadExportMessage, async (c, { params, query }) => {
    c.header("Content-Disposition", 'attachment; filename="message.eml"');
    return exporter.exportMessageBytes(
      c.env,
      c.var.membership.organizationId,
      params.id,
      query.fingerprint,
    );
  });
  exportRead(app, contracts.downloadExportAttachment, async (c, { params, query }) => {
    c.header("Content-Disposition", 'attachment; filename="attachment.bin"');
    return exporter.exportAttachmentBytes(
      c.env,
      c.var.membership.organizationId,
      params.id,
      params.attachmentId,
      query.fingerprint,
    );
  });
}
