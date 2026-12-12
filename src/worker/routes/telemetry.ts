import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { clientRoutePattern, reportClientError } from "../../core/contracts/telemetry.ts";
import type { AppEnv } from "../env.ts";
import { rateLimit } from "../middleware/session.ts";
import { errorBody } from "../observability/middleware.ts";
import { handle } from "./handle.ts";

// Enough of a client stack to locate the failing bundle frames.
const STACK_FRAMES = 8;
const MESSAGE_LENGTH = 300;
const STACK_LENGTH = 1_500;

/** The first frames of an untrusted stack, bounded; the logger redacts it again. */
function boundedStack(stack: string | undefined) {
  if (!stack) return undefined;
  return (
    stack
      .split("\n")
      .slice(0, STACK_FRAMES + 1)
      // Keep `file.js:12:34` positions; drop query strings and fragments in URLs.
      .map((line) => line.replace(/[?#][^\s):]*/g, "").slice(0, 200))
      .join("\n")
      .slice(0, STACK_LENGTH)
  );
}

// Anonymous by design: errors happen before sign-in too. That means anyone can
// write `client.error` records, so they are rate limited, size limited, logged
// at warn (an anonymous caller must not open Workers Issues), bounded,
// redacted by the logger, and must be read as untrusted text.
export function telemetryRoutes(app: Hono<AppEnv>) {
  handle(
    app,
    reportClientError,
    rateLimit((env) => env.TELEMETRY_RATE_LIMITER, "telemetry"),
    bodyLimit({
      maxSize: 16 * 1024,
      onError: (c) => c.json(errorBody("payload_too_large", "Report too large."), 413),
    }),
    (c, { body }) => {
      c.var.log.warn("client.error", {
        source: "client",
        platform: body.platform,
        release: body.release,
        route: body.route === undefined ? undefined : clientRoutePattern(body.route),
        errorName: body.name.slice(0, 64),
        errorMessage: body.message.slice(0, MESSAGE_LENGTH),
        errorStack: boundedStack(body.stack),
        userId: c.var.session?.user.id,
      });
      return { accepted: true as const };
    },
  );
}
