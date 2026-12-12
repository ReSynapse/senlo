import type { Hono } from "hono";
import { getMe } from "../../core/contracts/session.ts";
import type { AppEnv } from "../env.ts";
import { requireSession, sessionUser } from "../middleware/session.ts";
import { handle } from "./handle.ts";

export function meRoutes(app: Hono<AppEnv>) {
  handle(app, getMe, requireSession, (c) => ({ user: sessionUser(c) }));
}
