import type { Context, Hono } from "hono";
import * as contracts from "../../core/contracts/drive.ts";
import * as drive from "../drive.ts";
import type { AppEnv } from "../env.ts";
import {
  rateLimit,
  requireMembership,
  requireSession,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";
import { attachmentDisposition as disposition, downloadRequest } from "../file-download.ts";

/** The caller as Drive sees it, from the verified session and membership. */
function actor(c: Context<AppEnv>): drive.DriveActor {
  const { organizationId, role } = c.var.membership;
  return {
    orgId: organizationId,
    userId: sessionUser(c).id,
    admin: role.split(",").some((part) => part === "owner" || part === "admin"),
  };
}

export function driveRoutes(app: Hono<AppEnv>) {
  const privateFiles = async (c: Context<AppEnv>, next: () => Promise<void>) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  };
  const guards = [requireSession, requireMembership, privateFiles] as const;
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "drive-write");
  handle(app, contracts.listDrive, ...guards, (c, { query }) =>
    drive.listDriveFolder(c.env, actor(c), query.space, query.parentId),
  );
  handle(app, contracts.listDriveTrash, ...guards, (c, { query }) =>
    drive.listDriveTrash(c.env, actor(c), query.space),
  );
  handle(app, contracts.searchDrive, ...guards, (c, { query }) =>
    drive.searchDrive(c.env, actor(c), query.space, query.q),
  );
  handle(app, contracts.createDriveFolder, ...guards, limit, async (c, { body }) => {
    const item = await drive.createDriveFolder(c.env, actor(c), body);
    c.var.event.set({ driveItem: item.id });
    return { item };
  });
  handle(app, contracts.createDriveFile, ...guards, limit, async (c, { body }) => {
    const created = await drive.createDriveFile(c.env, actor(c), body);
    c.var.event.set({ driveItem: created.item.id, bytes: body.size });
    return created;
  });
  handle(app, contracts.attachDriveFile, ...guards, limit, async (c, { params, body }) => {
    const attachment = await drive.attachDriveFile(c.env, actor(c), params.id, body);
    c.var.event.set({ driveItem: params.id });
    return { attachment };
  });
  handle(app, contracts.saveAttachmentToDrive, ...guards, limit, async (c, { body }) => {
    const saved = await drive.saveAttachmentToDrive(c.env, actor(c), body);
    c.var.event.set({ driveItem: saved.item.id });
    return saved;
  });
  handle(app, contracts.uploadDriveContent, ...guards, limit, async (c, { params, body }) => ({
    item: await drive.uploadDriveContent(c.env, actor(c), params.id, body),
  }));
  handle(app, contracts.downloadDriveFile, ...guards, async (c, { params }) => {
    const file = await drive.streamDriveFile(
      c.env,
      actor(c),
      params.id,
      null,
      downloadRequest((name) => c.req.header(name)),
    );
    c.header("Content-Disposition", disposition(file.name));
    c.header("Content-Security-Policy", "sandbox; default-src 'none'");
    return file.body;
  });
  handle(app, contracts.listDriveVersions, ...guards, (c, { params }) =>
    drive.listDriveVersions(c.env, actor(c), params.id),
  );
  handle(app, contracts.createDriveVersion, ...guards, limit, async (c, { params, body }) => {
    const created = await drive.createDriveVersion(c.env, actor(c), params.id, body);
    c.var.event.set({ driveItem: params.id, bytes: body.size });
    return created;
  });
  handle(app, contracts.downloadDriveVersion, ...guards, async (c, { params }) => {
    const file = await drive.streamDriveFile(
      c.env,
      actor(c),
      params.id,
      params.versionId,
      downloadRequest((name) => c.req.header(name)),
    );
    c.header("Content-Disposition", disposition(file.name));
    c.header("Content-Security-Policy", "sandbox; default-src 'none'");
    return file.body;
  });
  handle(app, contracts.restoreDriveVersion, ...guards, limit, async (c, { params }) => ({
    item: await drive.restoreDriveVersion(c.env, actor(c), params.id, params.versionId),
  }));
  handle(app, contracts.updateDriveItem, ...guards, limit, async (c, { params, body }) => ({
    item: await drive.updateDriveItem(c.env, actor(c), params.id, body),
  }));
  handle(app, contracts.trashDriveItem, ...guards, limit, async (c, { params }) => ({
    item: await drive.trashDriveItem(c.env, actor(c), params.id),
  }));
  handle(app, contracts.restoreDriveItem, ...guards, limit, async (c, { params }) => ({
    item: await drive.restoreDriveItem(c.env, actor(c), params.id),
  }));
  handle(app, contracts.deleteDriveItem, ...guards, limit, (c, { params }) =>
    drive.deleteDriveItem(c.env, actor(c), params.id),
  );
}
