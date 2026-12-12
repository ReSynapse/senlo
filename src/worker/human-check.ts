// Cloudflare Turnstile on the anonymous auth requests that make senlo email an
// address the caller typed (ADR 0155). Better Auth's captcha plugin verifies the
// token; this wrapper decides when it applies and words the refusals.
import { captcha } from "better-auth/plugins";
import type { BetterAuthPlugin } from "better-auth";
import type { AppBindings } from "./env.ts";

/** Account creation, verification resend and password reset requests. */
export const HUMAN_CHECK_PATHS = [
  "/sign-up/email",
  "/send-verification-email",
  "/request-password-reset",
] as const;
/** Request header Better Auth's captcha plugin reads (src/core/models/human-check.ts). */
export const HUMAN_CHECK_HEADER = "x-captcha-response";
/** Cloudflare's documented test site and secret keys. They pass, fail or
 * expire on demand for any hostname, so they never protect a hosted environment. */
const TEST_KEY = /^[123]x0+[A-F]{2}$/;
const ALWAYS_PASS_SECRET = "1x0000000000000000000000000000000AA";

export function isTurnstileTestKey(key: string) {
  return TEST_KEY.test(key.trim());
}

export interface HumanCheckSettings {
  siteKey: string;
  /** Null fails every protected request closed (missing or test secret when hosted). */
  secretKey: string | null;
  /** Hosted tokens must have been solved on this environment's own hostname. */
  allowedHostnames?: string[];
}

/** Off without a site key. Local development falls back to the always-pass test
 * secret only for a test site key; hosted environments never accept test keys. */
export function humanCheckSettings(env: AppBindings): HumanCheckSettings | null {
  const siteKey = env.TURNSTILE_SITE_KEY?.trim();
  if (!siteKey) return null;
  const hosted = env.APP_ENV !== "development",
    configured = env.TURNSTILE_SECRET_KEY?.trim() ?? "",
    secret = configured || (!hosted && isTurnstileTestKey(siteKey) ? ALWAYS_PASS_SECRET : "");
  const usable = secret && !(hosted && (isTurnstileTestKey(siteKey) || isTurnstileTestKey(secret)));
  return {
    siteKey,
    secretKey: usable ? secret : null,
    ...(hosted && env.APP_URL ? { allowedHostnames: [new URL(env.APP_URL).hostname] } : {}),
  };
}

/** Signed-in verification resends, already rewritten to the session's own address. */
const signedInResends = new WeakSet<Request>();
export function exemptSignedInResend(request: Request) {
  signedInResends.add(request);
  return request;
}

function endpointPath(url: string, basePath: string) {
  let path = new URL(url).pathname;
  if (path.startsWith(basePath)) path = path.slice(basePath.length);
  path = path.replace(/\/{2,}/g, "/");
  if (!path.startsWith("/")) path = `/${path}`;
  return path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
}

function refusal(status: number, code: string, message: string) {
  return {
    response: new Response(JSON.stringify({ code, message }), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  };
}

export type HumanCheckOutcome = "required" | "failed" | "unavailable";

export function humanCheckPlugin(
  settings: HumanCheckSettings,
  options: {
    /** Native clients cannot show the widget yet (ADR 0117); they get web guidance. */
    nativeScheme?: string;
    onRefusal?: (outcome: HumanCheckOutcome) => void;
  } = {},
): BetterAuthPlugin {
  const verifier = settings.secretKey
    ? captcha({
        provider: "cloudflare-turnstile",
        secretKey: settings.secretKey,
        endpoints: [...HUMAN_CHECK_PATHS],
        allowedHostnames: settings.allowedHostnames,
      })
    : null;
  // Copy only: native and web requests face the same check.
  const native = (request: Request) =>
    Boolean(
      request.headers.get("expo-origin") ||
      (options.nativeScheme &&
        request.headers.get("origin")?.startsWith(`${options.nativeScheme}://`)),
    );
  return {
    id: "human-check",
    async onRequest(request, ctx) {
      const path = endpointPath(request.url, ctx.options.basePath ?? "/api/auth");
      if (!(HUMAN_CHECK_PATHS as readonly string[]).includes(path)) return;
      if (signedInResends.has(request)) return;
      const refuse = (outcome: HumanCheckOutcome) => {
        options.onRefusal?.(outcome);
        if (outcome === "required")
          return native(request)
            ? refusal(
                400,
                "HUMAN_CHECK_REQUIRED",
                "The app can't run the security check yet. Use ReSynapse Mail on the web for this step.",
              )
            : refusal(400, "HUMAN_CHECK_REQUIRED", "Complete the security check, then try again.");
        if (outcome === "failed")
          return refusal(403, "HUMAN_CHECK_FAILED", "The security check didn't pass. Try again.");
        return refusal(
          503,
          "HUMAN_CHECK_UNAVAILABLE",
          "The security check is unavailable. Try again in a few minutes.",
        );
      };
      if (!verifier) return refuse("unavailable");
      if (!request.headers.get(HUMAN_CHECK_HEADER)) return refuse("required");
      const result = await verifier.onRequest!(request, ctx);
      if (!result || !("response" in result)) return result;
      const { status } = result.response;
      return refuse(status === 400 ? "required" : status === 403 ? "failed" : "unavailable");
    },
  };
}
