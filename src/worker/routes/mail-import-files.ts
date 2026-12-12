import type { Hono } from "hono";
import { uploadImportAttachment } from "../../core/contracts/mail-import-files.ts";
import type { AppEnv } from "../env.ts";
import { uploadImportFile } from "../mail-import-files.ts";
import {
  requireAdmin,
  requireMembership,
  requireSession,
  rateLimit,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";

export function mailImportFileRoutes(app: Hono<AppEnv>) {
  handle(
    app,
    uploadImportAttachment,
    requireSession,
    requireMembership,
    requireAdmin,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-transfer"),
    async (c, { params, body }) => {
      const file = await uploadImportFile(
        c.env,
        c.var.membership.organizationId,
        params.id,
        params.entryId,
        params.attachmentId,
        body,
      );
      c.var.event.set({
        importId: params.id,
        importEntryId: params.entryId,
        importFileStaged: true,
      });
      return { file };
    },
  );
}
