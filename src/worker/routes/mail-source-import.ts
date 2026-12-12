import type { Hono } from "hono";
import * as c from "../../core/contracts/mail-source-import.ts";
import * as source from "../mail-source-import.ts";
import * as items from "../mail-source-items.ts";
import * as ic from "../../core/contracts/mail-source-items.ts";
import * as pc from "../../core/contracts/mail-source-publication.ts";
import * as publication from "../mail-source-publication.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  rateLimit,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";
import type { AppEnv } from "../env.ts";
export function mailSourceImportRoutes(app: Hono<AppEnv>) {
  const guards = [
    requireSession,
    requireMembership,
    requireAdmin,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-transfer"),
  ] as const;
  handle(app, c.createSourceImport, ...guards, async (ctx, { body }) => ({
    job: await source.beginSourceImport(ctx.env, ctx.var.membership.organizationId, body),
  }));
  handle(app, c.listSourceImports, ...guards, (ctx, { query }) =>
    source.listSourceJobs(ctx.env, ctx.var.membership.organizationId, query.cursor),
  );
  handle(app, c.readSourceImport, ...guards, async (ctx, { params }) => ({
    job: await source.readSourceJob(ctx.env, ctx.var.membership.organizationId, params.id),
  }));
  handle(app, c.registerSourceFile, ...guards, async (ctx, { params, body }) => ({
    file: await source.registerSourceFile(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      body,
    ),
  }));
  handle(app, c.batchSourceFiles, ...guards, async (ctx, { params, body }) => {
    const result = await source.batchSourceFiles(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      body,
    );
    ctx.var.event.set({ sourceImportId: params.id, sourceFileBatchCount: result.files.length });
    return result;
  });
  handle(app, c.listSourceFiles, ...guards, (ctx, { params, query }) =>
    source.listSourceFiles(ctx.env, ctx.var.membership.organizationId, params.id, query.after),
  );
  handle(app, c.describeSourceFile, ...guards, async (ctx, { params }) => ({
    file: await source.describeSourceFile(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.fileId,
    ),
  }));
  handle(app, c.reserveSourcePart, ...guards, async (ctx, { params, body }) => ({
    part: await source.reserveSourcePart(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.fileId,
      body,
    ),
  }));
  handle(app, c.uploadSourceChunk, ...guards, async (ctx, { params, body }) => {
    const part = await source.uploadSourceChunk(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.fileId,
      params.part,
      params.chunk,
      body,
    );
    ctx.var.event.set({
      sourceImportId: params.id,
      sourceFileId: params.fileId,
      sourceChunkStaged: true,
    });
    return { part };
  });
  handle(app, c.downloadSourceChunk, ...guards, (ctx, { params }) =>
    source.downloadSourceChunk(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.fileId,
      params.part,
      params.chunk,
    ),
  );
  handle(app, c.verifySourceFile, ...guards, async (ctx, { params }) => ({
    file: await source.verifySourceFile(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.fileId,
    ),
  }));
  handle(app, c.verifySourceImport, ...guards, async (ctx, { params }) => {
    const job = await source.verifySourceImport(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
    );
    ctx.var.event.set({
      sourceImportId: params.id,
      sourceProofState: job.state,
      verifiedSourceFiles: job.verifiedFiles,
    });
    return { job };
  });
  handle(app, ic.registerSourceItem, ...guards, async (ctx, { params, body }) => ({
    item: await items.registerSourceItem(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      body,
    ),
  }));
  handle(app, ic.listSourceItems, ...guards, (ctx, { params, query }) =>
    items.listSourceItems(ctx.env, ctx.var.membership.organizationId, params.id, query.after),
  );
  handle(app, ic.describeSourceItem, ...guards, async (ctx, { params }) => ({
    item: await items.describeSourceItem(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.itemId,
    ),
  }));
  handle(app, ic.uploadSourceItemChunk, ...guards, async (ctx, { params, body }) => ({
    item: await items.uploadSourceItemChunk(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.itemId,
      params.chunk,
      body,
    ),
  }));
  handle(app, ic.downloadSourceItemChunk, ...guards, (ctx, { params }) =>
    items.downloadSourceItemChunk(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.itemId,
      params.chunk,
    ),
  );
  handle(app, ic.verifySourceItem, ...guards, async (ctx, { params }) => ({
    item: await items.verifySourceItem(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.itemId,
    ),
  }));
  handle(app, ic.verifySourceItems, ...guards, async (ctx, { params }) => {
    const result = await items.verifySourceItems(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
    );
    ctx.var.event.set({
      sourceImportId: params.id,
      sourceItemsState: result.state,
      verifiedSourceItems: result.verifiedCount,
    });
    return { items: result };
  });
  handle(app, pc.beginSourcePublication, ...guards, async (ctx, { params }) => ({
    publication: await publication.beginSourcePublication(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
    ),
  }));
  handle(app, pc.registerSourcePublication, ...guards, async (ctx, { params, body }) => ({
    entry: await publication.registerSourcePublication(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.itemId,
      body,
    ),
  }));
  handle(app, pc.verifySourcePublicationMetadata, ...guards, async (ctx, { params }) => ({
    entry: await publication.verifySourcePublicationMetadata(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.entryId,
    ),
  }));
  handle(app, pc.verifySourcePublicationSnapshot, ...guards, async (ctx, { params }) => ({
    entry: await publication.verifySourcePublicationSnapshot(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      params.entryId,
    ),
  }));
  handle(app, pc.readSourcePublication, ...guards, (ctx, { params, query }) =>
    publication.readSourcePublication(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
      query.after,
    ),
  );
  handle(app, pc.completeSourcePublication, ...guards, async (ctx, { params }) => {
    const result = await publication.completeSourcePublication(
      ctx.env,
      ctx.var.membership.organizationId,
      params.id,
    );
    ctx.var.event.set({
      sourceImportId: params.id,
      sourcePublicationState: result.state,
      processedSourceItems: result.processedSourceItems,
    });
    return { publication: result };
  });
}
