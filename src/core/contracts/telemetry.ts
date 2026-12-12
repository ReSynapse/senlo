import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

// Client error reports. Clients send only what helps group and locate a
// failure; the server redacts again before logging, because anyone can call it.

export const clientErrorReport = z.object({
  /** "web", "ios", "android", ... */
  platform: z.string().min(1).max(20),
  /** Build identifier such as a git SHA, so Issues can tie errors to a release. */
  release: z.string().max(64).optional(),
  name: z.string().max(200),
  message: z.string().max(2_000),
  stack: z.string().max(8_000).optional(),
  /** Route pattern from `clientRoutePattern`. Never a raw path, query or fragment. */
  route: z.string().max(200).optional(),
});

// Segments after these hold IDs or tokens (`/accept-invitation/:id`, `/book/:publicId`).
const PARAMETER_PARENTS = new Set(["accept-invitation", "accept-address", "book"]);
const ROUTE_WORD = /^[a-z][a-z-]{0,39}$/;

/**
 * The pattern of a client route: `/accept-invitation/abc123` becomes
 * `/accept-invitation/:id`. Path parameters, and any segment that is not a
 * plain lowercase word, become `:id`; query strings and fragments are dropped.
 * Clients send this, and the server applies it again to untrusted reports.
 */
export function clientRoutePattern(path: string): string {
  const segments = path.split(/[?#]/, 1)[0]!.split("/").filter(Boolean).slice(0, 8);
  return `/${segments
    .map((segment, index) =>
      (index > 0 && PARAMETER_PARENTS.has(segments[index - 1]!)) || !ROUTE_WORD.test(segment)
        ? ":id"
        : segment,
    )
    .join("/")}`;
}

export type ClientErrorReport = z.infer<typeof clientErrorReport>;

export const reportClientError = defineEndpoint({
  method: "POST",
  path: "/api/telemetry/errors",
  body: clientErrorReport,
  response: z.object({ accepted: z.literal(true) }),
  status: 202,
});
