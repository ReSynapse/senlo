import { HTTPException } from "hono/http-exception";
import type { AppBindings } from "./env.ts";

export type ServiceMode = "live" | "recovery";
type ModeBindings = Pick<AppBindings, "SERVICE_MODE">;

/** Legacy environments stay live. An explicitly malformed setting fails closed. */
export function serviceMode(env: ModeBindings): ServiceMode {
  if (env.SERVICE_MODE === undefined || env.SERVICE_MODE === "live") return "live";
  if (env.SERVICE_MODE === "recovery") return "recovery";
  throw new HTTPException(503, {
    message: "Service mode is invalid. Recovery protection is active.",
  });
}

/** Recovery quarantines restored authority before any database/provider work. */
export function assertLiveService(env: ModeBindings): void {
  if (serviceMode(env) !== "live")
    throw new HTTPException(503, { message: "Service is in recovery mode." });
}
