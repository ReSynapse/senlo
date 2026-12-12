import type { Hono } from "hono";
import * as contracts from "../../core/contracts/mail-transfer.ts";
import type { AppEnv } from "../env.ts";
import {
  requireAdmin,
  requireMembership,
  requireSession,
  rateLimit,
} from "../middleware/session.ts";
import * as transfer from "../mail-transfer.ts";
import { handle } from "./handle.ts";
import { fileBucket } from "../attachments.ts";
import { downloadRequest, storedFileDownload } from "../file-download.ts";
import { retainedSourceEvidence } from "../mail-archive-evidence.ts";
import {
  listPortableV2Imports,
  readPortableV2Import,
} from "../../core/contracts/mail-import-v2.ts";

export function mailTransferRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership, requireAdmin] as const;
  const limit = rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-transfer");
  handle(app, listPortableV2Imports, ...guards, limit, (c, { query }) =>
    transfer.listPortableImports(c.env, c.var.membership.organizationId, query.cursor),
  );
  handle(app, readPortableV2Import, ...guards, limit, (c, { params, query }) =>
    transfer.readPortableImport(c.env, c.var.membership.organizationId, params.id, query.cursor),
  );
  handle(app, contracts.createMailImport, ...guards, limit, async (c, { body }) => ({
    job: await transfer.beginImport(c.var.db, c.var.membership.organizationId, body),
  }));
  handle(app, contracts.listMailImports, ...guards, (c, { query }) =>
    transfer.listImports(c.var.db, c.var.membership.organizationId, query.cursor),
  );
  handle(app, contracts.registerImportEntries, ...guards, limit, async (c, { params, body }) => ({
    entries: await transfer.registerEntries(
      c.env,
      c.var.membership.organizationId,
      params.id,
      body.entries,
    ),
  }));
  handle(app, contracts.readMailImport, ...guards, (c, { params, query }) =>
    transfer.readImport(c.var.db, c.var.membership.organizationId, params.id, query.cursor),
  );
  handle(app, contracts.uploadImportMessage, ...guards, limit, async (c, { params, body }) => {
    const entry = await transfer.importMessage(
      c.env,
      c.var.membership.organizationId,
      params.id,
      params.entryId,
      body,
    );
    c.var.event.set({ importId: params.id, importEntryId: entry.id, importState: entry.state });
    return { entry };
  });
  handle(app, contracts.rejectImportEntry, ...guards, limit, async (c, { params, body }) => ({
    entry: await transfer.rejectEntry(
      c.var.db,
      c.var.membership.organizationId,
      params.id,
      params.entryId,
      body.reason,
    ),
  }));
  handle(app, contracts.completeMailImport, ...guards, limit, (c, { params }) =>
    transfer.finishImport(c.var.db, c.var.membership.organizationId, params.id),
  );
  handle(
    app,
    contracts.downloadOriginalMessage,
    requireSession,
    requireMembership,
    async (c, { params }) => {
      const original = await transfer.ownedOriginal(
        c.env,
        c.var.membership.organizationId,
        params.id,
      );
      c.header("Content-Disposition", 'attachment; filename="original.eml"');
      return storedFileDownload(
        fileBucket(c.env),
        original,
        downloadRequest((name) => c.req.header(name)),
        "Original message storage is unavailable. Restore it before continuing.",
      );
    },
  );
  handle(
    app,
    contracts.originalMessageMetadata,
    requireSession,
    requireMembership,
    async (c, { params }) => {
      const original = await transfer.ownedOriginal(
        c.env,
        c.var.membership.organizationId,
        params.id,
      );
      const evidence =
        original.mimeKind === "original" ? await retainedSourceEvidence(c.env, original) : original;
      return {
        sha256: evidence.sha256,
        size: evidence.size,
        source: evidence.source,
        mimeKind: original.mimeKind,
        metadata: evidence.metadata,
        labels: evidence.labels,
      };
    },
  );
}
