import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as contracts from "../../core/contracts/attachments.ts";
import {
  attachmentRows,
  attachDraftFile,
  copyDraftFiles,
  decodeFile,
  detachDraftFile,
  downloadOwnedAttachment,
  readOwnedAttachment,
} from "../attachments.ts";
import { attachmentDisposition, downloadRequest } from "../file-download.ts";
import type { AppEnv } from "../env.ts";
import { requireMembership, requireSession, rateLimit } from "../middleware/session.ts";
import { handle } from "./handle.ts";

export function attachmentRoutes(app: Hono<AppEnv>) {
  const privateFiles = async (c: import("hono").Context<AppEnv>, next: () => Promise<void>) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  };
  const guards = [requireSession, requireMembership, privateFiles] as const;
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-write");
  handle(app, contracts.listAttachments, ...guards, async (c, { params }) => ({
    attachments: await attachmentRows(c.env, c.var.membership.organizationId, params.id),
  }));
  handle(app, contracts.readAttachment, ...guards, (c, { params }) =>
    readOwnedAttachment(c.env, c.var.membership.organizationId, params.id, params.attachmentId),
  );
  handle(app, contracts.downloadAttachmentContent, ...guards, async (c, { params }) => {
    const { attachment, file } = await downloadOwnedAttachment(
      c.env,
      c.var.membership.organizationId,
      params.id,
      params.attachmentId,
      downloadRequest((name) => c.req.header(name)),
    );
    // Opaque bytes: a navigated download never renders or runs as a page.
    c.header("Content-Disposition", attachmentDisposition(attachment.filename));
    c.header("Content-Security-Policy", "sandbox; default-src 'none'");
    return file;
  });
  handle(app, contracts.uploadAttachment, ...guards, limit, async (c, { params, body }) => ({
    attachment: await attachDraftFile(
      c.env,
      c.var.membership.organizationId,
      params.id,
      { filename: body.filename, type: body.type, bytes: decodeFile(body.content) },
      body.uploadId,
    ),
  }));
  handle(app, contracts.uploadAttachmentContent, ...guards, limit, async (c, { params, body }) => {
    const header = c.req.header(contracts.ATTACHMENT_METADATA_HEADER);
    function metadata() {
      try {
        return contracts.attachmentUploadMetadata.parse(
          JSON.parse(decodeURIComponent(header ?? "")),
        );
      } catch {
        throw new HTTPException(422, { message: "Invalid attachment name, type or upload ID." });
      }
    }
    const { filename, type, uploadId } = metadata();
    return {
      attachment: await attachDraftFile(
        c.env,
        c.var.membership.organizationId,
        params.id,
        { filename, type, bytes: body },
        uploadId,
      ),
    };
  });
  handle(app, contracts.copyAttachments, ...guards, limit, async (c, { params, body }) => {
    const attachments = await copyDraftFiles(
      c.env,
      c.var.membership.organizationId,
      params.id,
      body.fromMailId,
      body.attachmentIds,
    );
    c.var.event.set({ mailId: params.id, copiedAttachments: attachments.length });
    return { attachments };
  });
  handle(app, contracts.removeAttachment, ...guards, limit, (c, { params }) =>
    detachDraftFile(c.env, c.var.membership.organizationId, params.id, params.attachmentId),
  );
}
