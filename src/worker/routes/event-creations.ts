import type { Hono } from "hono";
import {
  cancelEventCreation as cancelEventCreationEndpoint,
  getEventCreation,
  putEventCreation,
} from "../../core/contracts/event-creations.ts";
import type { AppEnv } from "../env.ts";
import { cancelEventCreation, readEventCreation, saveEventCreation } from "../event-creations.ts";
import { rateLimit, requireMembership, requireSession } from "../middleware/session.ts";
import { handle } from "./handle.ts";

export function eventCreationRoutes(app: Hono<AppEnv>) {
  // Preserve the existing calendar's member access policy. Creation receipts
  // additionally belong to the exact initiating user in that current workspace.
  const guards = [requireSession, requireMembership] as const;
  handle(app, getEventCreation, ...guards, (c, { params }) => readEventCreation(c, params.id));
  handle(
    app,
    putEventCreation,
    ...guards,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-write"),
    (c, { params, body }) => saveEventCreation(c, params.id, body),
  );
  handle(
    app,
    cancelEventCreationEndpoint,
    ...guards,
    rateLimit((env) => env.AUTH_RATE_LIMITER, "mail-write"),
    (c, { params, body }) => cancelEventCreation(c, params.id, body),
  );
}
