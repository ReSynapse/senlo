import type { Hono } from "hono";
import {
  reserveImportObject,
  readImportObject,
  uploadImportObjectChunk,
  sealImportObject,
  publishImportSnapshot,
} from "../../core/contracts/mail-import-v2.ts";
import type { AppEnv } from "../env.ts";
import {
  reserveObject,
  readObject,
  uploadObjectChunk,
  sealObject,
} from "../mail-import-objects.ts";
import {
  requireAdmin,
  requireMembership,
  requireSession,
  rateLimit,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";
import { publishSnapshot } from "../mail-import-publication.ts";

export function mailImportObjectRoutes(app: Hono<AppEnv>) {
  const limits = rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-transfer");
  handle(
    app,
    publishImportSnapshot,
    requireSession,
    requireMembership,
    requireAdmin,
    limits,
    async (c, { params }) => {
      const result = await publishSnapshot(
        c.env,
        c.var.membership.organizationId,
        params.id,
        params.entryId,
      );
      c.var.event.set({
        importId: params.id,
        importEntryId: params.entryId,
        importPublicationState: result.state,
      });
      return result;
    },
  );
  handle(
    app,
    reserveImportObject,
    requireSession,
    requireMembership,
    requireAdmin,
    limits,
    async (c, { params, body }) => {
      const object = await reserveObject(
        c.env,
        c.var.membership.organizationId,
        params.id,
        params.entryId,
        body,
      );
      c.var.event.set({
        importId: params.id,
        importEntryId: params.entryId,
        importObjectReserved: true,
      });
      return { object };
    },
  );
  handle(
    app,
    readImportObject,
    requireSession,
    requireMembership,
    requireAdmin,
    limits,
    async (c, { params }) => ({
      object: await readObject(
        c.env,
        c.var.membership.organizationId,
        params.id,
        params.entryId,
        params.objectId,
      ),
    }),
  );
  handle(
    app,
    uploadImportObjectChunk,
    requireSession,
    requireMembership,
    requireAdmin,
    limits,
    async (c, { params, body }) => {
      const object = await uploadObjectChunk(
        c.env,
        c.var.membership.organizationId,
        params.id,
        params.entryId,
        params.objectId,
        params.index,
        body,
      );
      c.var.event.set({
        importId: params.id,
        importEntryId: params.entryId,
        importChunkStaged: true,
      });
      return { object };
    },
  );
  handle(
    app,
    sealImportObject,
    requireSession,
    requireMembership,
    requireAdmin,
    limits,
    async (c, { params }) => {
      const object = await sealObject(
        c.env,
        c.var.membership.organizationId,
        params.id,
        params.entryId,
        params.objectId,
      );
      c.var.event.set({
        importId: params.id,
        importEntryId: params.entryId,
        importObjectSealed: true,
      });
      return { object };
    },
  );
}
