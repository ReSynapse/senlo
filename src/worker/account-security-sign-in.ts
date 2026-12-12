import { APIError, type createAuthMiddleware } from "better-auth/api";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";

/** Password sign-in throttle (ADR 0126). Counters are keyed digests of the
 * submitted address, so unknown and existing accounts are refused identically.
 * Only failures stay charged: a session refunds its reservation. MFA and proof
 * verification never read these counters. */
export const SIGN_IN_POLICY = {
  /** Failures per address from one client IP, or from one known device. */
  sourceLimit: 10,
  sourceWindow: 15 * 60_000,
  /** Failures per address from every source before only known devices may try. */
  accountLimit: 100,
  accountWindow: 60 * 60_000,
  deviceMaxAgeSeconds: 180 * 24 * 60 * 60,
} as const;
/** Rows live in Better Auth's expiring verification store, which deletes expired
 * rows on every lookup. The id is the keyed digest; nothing else identifies them. */
const IDENTIFIER = "senlo:sign-in-throttle";
const DEVICE_COOKIE = "sign_in_device";
const now = SECURITY_NOW_SQL;

async function digest(secret: string, parts: string[]) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(["senlo-sign-in", ...parts].join("\0")),
  );
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function signInThrottleKey(
  secret: string,
  kind: "account" | "ip" | "device",
  email: string,
  source = "",
) {
  return digest(secret, [kind, email.trim().toLowerCase(), source]);
}

const refused = () =>
  new APIError("TOO_MANY_REQUESTS", {
    code: "SECURITY_RATE_LIMITED",
    message: "Too many sign-in attempts. Try again later.",
  });

type CookieContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];
export type SignInReservation = { source: string; account: string; email: string };

/** Charges one attempt before Better Auth checks the password. A refused
 * reservation changes no counter. */
export async function reserveSignIn(
  db: D1Database,
  ctx: CookieContext,
  input: { email: string; ip: string },
): Promise<SignInReservation> {
  const email = input.email.trim().toLowerCase(),
    secret = ctx.context.secret;
  // A device that signed in to this address before keeps its own budget, so a
  // distributed attack on the address cannot lock its owner out of that device.
  const device = await ctx.getSignedCookie(
    ctx.context.createAuthCookie(DEVICE_COOKIE).name,
    secret,
  );
  const [nonce, tag] = typeof device === "string" ? device.split(":") : [];
  const known = Boolean(
    nonce && tag && tag === (await digest(secret, ["device-account", email])).slice(0, 32),
  );
  const account = await signInThrottleKey(secret, "account", email),
    source = await signInThrottleKey(
      secret,
      known ? "device" : "ip",
      email,
      known ? nonce : input.ip,
    );
  if (
    !known &&
    (await db
      .prepare(
        `SELECT 1 AS hit FROM verification WHERE id=? AND identifier=? AND expires_at>${now} AND CAST(value AS INTEGER)>=?`,
      )
      .bind(account, IDENTIFIER, SIGN_IN_POLICY.accountLimit)
      .first())
  )
    throw refused();
  const charge = (key: string, window: number, limit: number) =>
    db
      .prepare(
        `INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at)
         VALUES(?,?,'1',${now}+?,${now},${now})
         ON CONFLICT(id) DO UPDATE SET
           value=CASE WHEN expires_at<=${now} THEN '1' ELSE CAST(CAST(value AS INTEGER)+1 AS TEXT) END,
           expires_at=CASE WHEN expires_at<=${now} THEN ${now}+? ELSE expires_at END,
           updated_at=${now}
         WHERE identifier=excluded.identifier AND (expires_at<=${now} OR CAST(value AS INTEGER)<?)
         RETURNING value`,
      )
      .bind(key, IDENTIFIER, window, window, limit);
  if (!(await charge(source, SIGN_IN_POLICY.sourceWindow, SIGN_IN_POLICY.sourceLimit).first()))
    throw refused();
  await charge(account, SIGN_IN_POLICY.accountWindow, Number.MAX_SAFE_INTEGER).run();
  return { source, account, email };
}

/** A new session proves the password: refund this attempt and remember the device. */
export async function settleSignIn(
  db: D1Database,
  ctx: CookieContext,
  reservation: SignInReservation,
) {
  await db.batch([
    db
      .prepare("DELETE FROM verification WHERE id=? AND identifier=?")
      .bind(reservation.source, IDENTIFIER),
    db
      .prepare(
        "UPDATE verification SET value=CAST(CAST(value AS INTEGER)-1 AS TEXT) WHERE id=? AND identifier=?",
      )
      .bind(reservation.account, IDENTIFIER),
    // A successful sign-in leaves no row behind once nothing else is charged.
    db
      .prepare("DELETE FROM verification WHERE id=? AND identifier=? AND CAST(value AS INTEGER)<=0")
      .bind(reservation.account, IDENTIFIER),
  ]);
  const secret = ctx.context.secret,
    cookie = ctx.context.createAuthCookie(DEVICE_COOKIE, {
      maxAge: SIGN_IN_POLICY.deviceMaxAgeSeconds,
    });
  const tag = (await digest(secret, ["device-account", reservation.email])).slice(0, 32);
  await ctx.setSignedCookie(cookie.name, `${crypto.randomUUID()}:${tag}`, secret, {
    ...cookie.attributes,
    maxAge: SIGN_IN_POLICY.deviceMaxAgeSeconds,
  });
}
