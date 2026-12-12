import { createApp } from "../../src/worker/app.ts";
import type { OutgoingEmail } from "../../src/worker/email/index.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import type { DomainFactory } from "../../src/worker/domains.ts";
import type { PolarFactory } from "../../src/worker/routes/billing.ts";
import { withObjectEncryption } from "../../src/worker/object-store.ts";
import { createLogger, type LogFields, type LogLevel } from "../../src/worker/observability/log.ts";
import { createTestD1 } from "./d1.ts";
import { TURNSTILE_TOKEN } from "./turnstile.ts";
import { LOCAL_SIGNUP_INVITE_CODE } from "../../src/worker/signup-admission.ts";
import { SIGNUP_PROOF_COOKIE } from "../../src/worker/signup-proof.ts";

export const ORIGIN = "https://app.test";

export function allowAll(): RateLimit {
  return { limit: async () => ({ success: true }) };
}

export function denyAll(): RateLimit {
  return { limit: async () => ({ success: false }) };
}

export interface LogRecord extends LogFields {
  level: LogLevel;
  event: string;
}

/** The Worker app on a fresh in-memory D1, with logs captured instead of printed. */
export async function createTestApp(
  overrides: Partial<AppBindings> = {},
  options: {
    polar?: PolarFactory;
    domains?: DomainFactory;
    mailSetup?: import("../../src/worker/mail-setup.ts").MailSetupFactory;
    metadataFetch?: NonNullable<Parameters<typeof createApp>[0]>["metadataFetch"];
    notion?: NonNullable<Parameters<typeof createApp>[0]>["notion"];
    /** Makes the email provider throw this error for a message instead of sending it. */
    emailFailure?: (message: OutgoingEmail) => Error | undefined;
  } = {},
) {
  const d1 = await createTestD1();
  const logs: LogRecord[] = [];
  const log = createLogger(
    {},
    { minLevel: "debug", sink: (_, record) => logs.push(record as LogRecord) },
  );
  // Sends are recorded synchronously, so tests can read them right after the
  // request even though auth mail is sent in the background.
  const outbox: OutgoingEmail[] = [];
  const app = createApp({
    log,
    polar: options.polar,
    domains: options.domains,
    mailSetup: options.mailSetup,
    metadataFetch: options.metadataFetch,
    notion: options.notion,
    email: () => ({
      provider: "test",
      send: async (message) => {
        const failure = options.emailFailure?.(message);
        if (failure) throw failure;
        outbox.push(message);
      },
    }),
  });
  const env: AppBindings = withObjectEncryption({
    PRODUCT_NAME: "test-product",
    PRODUCT_DISPLAY_NAME: "Test Product",
    MAIL_DOMAIN: "senlo.me",
    APP_ENV: "development",
    APP_URL: ORIGIN,
    DB: d1.db,
    MAIL_FILES: d1.filesBucket,
    ERASURE_JOURNAL: d1.journalBucket,
    BETTER_AUTH_SECRET: "test-secret-that-is-long-enough-0123456789",
    AUTH_SECURITY_GENERATION: "test-security-generation-not-a-live-secret-0001",
    ACCOUNT_FACTOR_KEY: "test-factor-key-not-a-live-secret-0123456789",
    AUTH_RATE_LIMITER: allowAll(),
    TELEMETRY_RATE_LIMITER: allowAll(),
    // Staging fixtures sign up arbitrary accounts; hosted registration otherwise
    // fails closed without an owner (test/worker/registration-policy.test.ts).
    UNSAFE_OPEN_REGISTRATION: "true",
    // Stored files are encrypted in every app test (ADR 0151).
    MAIL_OBJECT_ENCRYPTION: "strict",
    MAIL_OBJECT_KEY: "1:" + btoa(String.fromCharCode(...new Uint8Array(32).fill(41))),
    ...overrides,
  });

  async function request(path: string, init: RequestInit & { cookie?: string } = {}) {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (init.body !== undefined && !headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
    headers.set("origin", ORIGIN);
    return app.request(`${ORIGIN}${path}`, { ...init, headers }, env);
  }

  /** Signs up a new user and returns the session cookie to send on later requests.
   * Public signup sends the friends code (ADR 0172) and, when given, an address name. */
  async function signUp(email: string, name = "Test User", localPart?: string) {
    const response = await request("/api/auth/sign-up/email", {
      method: "POST",
      // Ignored unless the fixture enables Turnstile (test/support/turnstile.ts).
      headers: TURNSTILE_TOKEN,
      // Accepts the configured terms version, as the web sign-up page does (ADR 0153).
      body: JSON.stringify({
        name,
        email,
        password: "correct-horse-battery",
        ...(env.TERMS_VERSION ? { termsVersion: env.TERMS_VERSION } : {}),
        ...(env.PUBLIC_SIGNUP_ENABLED === "true"
          ? { inviteCode: env.SIGNUP_INVITE_CODE ?? LOCAL_SIGNUP_INVITE_CODE }
          : {}),
        ...(localPart ? { localPart } : {}),
      }),
    });
    if (response.status !== 200) {
      throw new Error(`sign-up failed: ${response.status} ${await response.text()}`);
    }
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    return { cookie };
  }

  /** The most recent email to an address, with the first link in its text. */
  function lastEmail(to: string) {
    const message = outbox.findLast((item) => item.to === to);
    const link = message?.text.match(/https?:\/\/\S+/)?.[0];
    return message ? { ...message, link } : undefined;
  }

  /**
   * Follows the latest verification link for an address and returns the
   * session cookie it issues (verification signs in with a fresh session).
   * Like the signup browser, it sends the signup proof cookie (ADR 0195).
   */
  async function verifyEmail(to: string, cookie: string) {
    const message = outbox.findLast((item) => item.to === to && item.template === "verify-email");
    if (!message) throw new Error(`no verification email for ${to}`);
    const link = new URL(message.text.match(/https?:\/\/\S+/)![0]);
    const proof = cookie
      .split("; ")
      .filter((part) => part.startsWith(`${SIGNUP_PROOF_COOKIE}=`))
      .join("; ");
    const response = await request(`${link.pathname}${link.search}`, {
      redirect: "manual",
      ...(proof ? { cookie: proof } : {}),
    });
    return mergeCookies(cookie, response);
  }

  return {
    app,
    env,
    /** The bucket under the encrypting store, holding stored (ciphertext) bytes. */
    storedFiles: d1.filesBucket,
    /** The logger behind `logs`, for code run outside a request (email trigger, queue). */
    log,
    logs,
    outbox,
    lastEmail,
    verifyEmail,
    request,
    signUp,
    dispose: d1.dispose,
  };
}

/** Applies Set-Cookie from a response on top of an existing cookie header. */
export function mergeCookies(cookie: string, response: Response) {
  const jar = new Map(cookie.split("; ").map((part) => [part.split("=")[0]!, part]));
  for (const value of response.headers.getSetCookie()) {
    const pair = value.split(";")[0]!;
    jar.set(pair.split("=")[0]!, pair);
  }
  return [...jar.values()].join("; ");
}
