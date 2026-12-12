import type { Hono } from "hono";
import type { AppEnv } from "../env.ts";
import { handle } from "./handle.ts";
import { getDataExport } from "../../core/contracts/data-export.ts";
import { buildDataExport } from "../data-export.ts";
import { rateLimit, requireSession } from "../middleware/session.ts";

/** A person's own account data plus their active workspace's non-mail content.
 * The path is a sensitive GET, so protected accounts approve each download with
 * an exact action proof, as with mail export (ADR 0174). */
export function dataExportRoutes(app: Hono<AppEnv>) {
  handle(
    app,
    getDataExport,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "data-export"),
    requireSession,
    (c) => buildDataExport(c),
  );
}
