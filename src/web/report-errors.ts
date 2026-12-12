import { clientRoutePattern, reportClientError } from "../core/contracts/telemetry.ts";
import type { ApiClient } from "../core/api/client.ts";

const MAX_REPORTS_PER_PAGE = 10;

/**
 * Forwards uncaught browser errors to /api/telemetry/errors, where they are
 * logged at `warn` level as untrusted reports. Reports carry the route pattern
 * only: paths hold invitation IDs, query strings and fragments tokens.
 */
export function installErrorReporting(api: ApiClient, release: string) {
  const seen = new Set<string>();
  let sent = 0;

  function send(error: unknown) {
    const normalized =
      error instanceof Error
        ? error
        : new Error(typeof error === "string" ? error : "Non-Error thrown");
    const fingerprint = `${normalized.name}:${normalized.message}`;
    if (seen.has(fingerprint) || sent >= MAX_REPORTS_PER_PAGE) return;
    seen.add(fingerprint);
    sent += 1;
    void api
      .call(reportClientError, {
        body: {
          platform: "web",
          release,
          name: normalized.name.slice(0, 200),
          message: normalized.message.slice(0, 2_000),
          stack: normalized.stack?.slice(0, 8_000),
          route: clientRoutePattern(location.pathname).slice(0, 200),
        },
      })
      .catch(() => {
        // Reporting must never surface its own failures to the user.
      });
  }

  addEventListener("error", (event) => send(event.error ?? event.message));
  addEventListener("unhandledrejection", (event) => send(event.reason));
  return { report: send };
}
