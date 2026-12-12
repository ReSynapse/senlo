import type { Context, MiddlewareHandler } from "hono";
import type { AppBindings, AppEnv } from "./env.ts";
import { errorBody } from "./observability/middleware.ts";

/** The published terms version accounts must accept (ADR 0153). Empty requires none;
 * public signup refuses to open without one (`publicSignupEnabled`). */
export function termsVersion(env: AppBindings): string | null {
  const value = env.TERMS_VERSION?.trim() ?? "";
  if (!value) return null;
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,31}$/.test(value))
    throw new Error("TERMS_VERSION must be a short version such as 2026-10-29.");
  return value;
}

export const TERMS_REQUIRED = "Accept the Terms and Acceptable Use Policy to continue.";
export const TERMS_CHANGED = "The terms changed. Reload the page and review them again.";

/** Records one acceptance; repeating the same version keeps the first time. */
export function recordTermsAcceptance(db: D1Database, userId: string, version: string) {
  return db
    .prepare(
      "INSERT INTO terms_acceptance(id,user_id,version,accepted_at) VALUES(?,?,?,?) ON CONFLICT(user_id,version) DO NOTHING",
    )
    .bind(crypto.randomUUID(), userId, version, Date.now());
}

/** The version this account still has to accept, or null. */
export async function termsRequirement(env: AppBindings, db: D1Database, userId: string) {
  const version = termsVersion(env);
  if (!version) return null;
  const row = await db
    .prepare("SELECT 1 AS ok FROM terms_acceptance WHERE user_id=? AND version=?")
    .bind(userId, version)
    .first<{ ok: number }>();
  return row ? null : version;
}

/**
 * Email sign-up states the exact version the person reviewed. Checked before Better Auth,
 * whose generic duplicate response would otherwise hide the refusal. The same
 * answer for every address keeps account existence private.
 */
export const signUpTerms: MiddlewareHandler<AppEnv> = async (c, next) => {
  const version = termsVersion(c.env);
  if (!version) return next();
  const body: unknown = await c.req.raw
    .clone()
    .json()
    .catch(() => null);
  const accepted =
    body && typeof body === "object" && "termsVersion" in body ? body.termsVersion : undefined;
  if (accepted === version) return next();
  return termsRefusal(c, accepted === undefined || accepted === null || accepted === "");
};

export function termsRefusal(c: Context<AppEnv>, missing: boolean) {
  c.var.event.set({ termsRefused: missing ? "missing" : "changed" });
  return missing
    ? c.json(errorBody("terms_required", TERMS_REQUIRED, c.var.requestId), 400)
    : c.json(errorBody("terms_changed", TERMS_CHANGED, c.var.requestId), 409);
}
