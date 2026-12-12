// An unverified signup does not hold its email address (ADR 0195). A verification link
// proves the mailbox, never the password, so:
//
// - signing up again for an address whose account is still unverified replaces that
//   account's password, name and reserved address, then mails a fresh link;
// - a link signs in only the browser that chose the account's current password. Opened
//   anywhere else it confirms the email and the person signs in with their password;
// - for an account a second signup replaced, a link opened anywhere else also ends the
//   password, so only the mailbox owner can set one (password reset).
//
// Every signup response carries the same kind of proof cookie, so it reveals nothing
// about whether the address had an account.
import type { Context } from "hono";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { hashPassword, signJWT, verifyJWT } from "better-auth/crypto";
import type { AppEnv } from "./env.ts";
import { securityDigest } from "./account-security.ts";
import { recordTermsAcceptance } from "./terms.ts";

export const SIGNUP_PROOF_COOKIE = "senlo.signup-proof";
const PROOF_SECONDS = 24 * 60 * 60;
/** A replaced account stays contested until its email is confirmed. */
const CONTESTED_MS = 7 * 24 * 60 * 60 * 1000;
const VERIFY_PATH = "/api/auth/verify-email";

const proofKey = async (nonce: string) => `signup-proof:${await securityDigest(nonce)}`;
const contestedKey = (userId: string) => `signup-contested:${userId}`;
const binding = async (userId: string, passwordHash: string) =>
  `${userId}:${await securityDigest(passwordHash)}`;

function insertMarker(db: D1Database, identifier: string, value: string, ttlMs: number) {
  const now = Date.now();
  return [
    db.prepare("DELETE FROM verification WHERE identifier=?").bind(identifier),
    db
      .prepare(
        "INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?)",
      )
      .bind(crypto.randomUUID(), identifier, value, now + ttlMs, now, now),
  ];
}

export interface SignupReplacement {
  user: { id: string; email: string };
  request?: Request;
  appName: string;
  baseURL: string;
  secret: string;
  termsVersion?: string | null;
  send(url: string): void;
}

export function signupProof(c: Context<AppEnv>, options: { requireVerification: boolean }) {
  // One per request: createAuth runs for every request (middleware/session.ts).
  const nonce = crypto.randomUUID() + crypto.randomUUID();
  const db = c.env.DB;

  /** The browser that sent this signup chose `passwordHash` for this account. */
  async function record(userId: string, passwordHash: string) {
    if (!options.requireVerification) return;
    await db.batch(
      insertMarker(
        db,
        await proofKey(nonce),
        await binding(userId, passwordHash),
        PROOF_SECONDS * 1000,
      ),
    );
  }

  /** Better Auth found an account for this email. An unverified one is taken over
   * by this admitted signup; a verified one is left alone (generic answer). */
  async function replaceUnverified(input: SignupReplacement) {
    const admission = c.var.signupAdmission;
    if (!admission || !options.requireVerification) return;
    const body: unknown = await input.request?.json().catch(() => null);
    if (!body || typeof body !== "object") return;
    const { password, name, termsVersion, callbackURL } = body as Record<string, unknown>;
    // Better Auth has already checked the email, password length and callback URL.
    if (typeof password !== "string" || typeof name !== "string") return;
    const hash = await hashPassword(password),
      now = Date.now(),
      userId = input.user.id;
    const unverified = "EXISTS(SELECT 1 FROM user WHERE id=? AND email_verified=0)";
    const guarded = (sql: string, ...params: unknown[]) =>
      db.prepare(`${sql} AND ${unverified}`).bind(...params, userId);
    const results = await db.batch([
      guarded(
        "UPDATE account SET password=?,updated_at=? WHERE user_id=? AND provider_id='credential'",
        hash,
        now,
        userId,
      ),
      // Any security state bound to the old password is stale.
      guarded(
        "UPDATE account_security SET epoch=epoch+1,changed_at=? WHERE user_id=? AND credential_pending IS NULL",
        now,
        userId,
      ),
      ...["session", "oauth_access_token", "oauth_refresh_token", "oauth_consent"].map((table) =>
        guarded(`DELETE FROM ${table} WHERE user_id=?`, userId),
      ),
      guarded("UPDATE user SET name=?,updated_at=? WHERE id=?", name.trim(), now, userId),
      // The earlier signup's name was never used (no mailbox before verification);
      // this signup's choice replaces it (ADR 0172).
      guarded(
        "DELETE FROM public_address_reservation WHERE user_id=? AND NOT EXISTS(SELECT 1 FROM mailbox b WHERE b.address=public_address_reservation.address)",
        userId,
      ),
      ...(admission.address
        ? [
            db
              .prepare(
                `INSERT INTO public_address_reservation(address,user_id,created_at) SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM mailbox WHERE address=?) AND NOT EXISTS(SELECT 1 FROM public_address_reservation WHERE user_id=?) AND ${unverified} ON CONFLICT DO NOTHING`,
              )
              .bind(admission.address, userId, now, admission.address, userId, userId),
          ]
        : []),
    ]);
    if (!results[0]?.meta.changes) return; // Verified meanwhile, or no password account.
    await db.batch([
      ...insertMarker(db, await proofKey(nonce), await binding(userId, hash), PROOF_SECONDS * 1000),
      ...insertMarker(db, contestedKey(userId), "1", CONTESTED_MS),
      ...(input.termsVersion && termsVersion === input.termsVersion
        ? [recordTermsAcceptance(db, userId, input.termsVersion)]
        : []),
    ]);
    const token = await signJWT({ email: input.user.email.toLowerCase() }, input.secret, 3600);
    const callback = encodeURIComponent(typeof callbackURL === "string" ? callbackURL : "/");
    input.send(`${input.baseURL}${VERIFY_PATH}?token=${token}&callbackURL=${callback}`);
  }

  const plugin: BetterAuthPlugin = {
    id: "signup-proof",
    hooks: {
      after: [
        {
          matcher: (ctx) => ctx.path === "/sign-up/email",
          handler: createAuthMiddleware(async (ctx) => {
            if (!options.requireVerification || ctx.context.returned instanceof Error) return;
            ctx.setCookie(SIGNUP_PROOF_COOKIE, nonce, {
              httpOnly: true,
              secure: ctx.context.baseURL.startsWith("https://"),
              sameSite: "lax",
              path: VERIFY_PATH,
              maxAge: PROOF_SECONDS,
            });
          }),
        },
      ],
      before: [
        {
          matcher: (ctx) => ctx.path === "/verify-email",
          handler: createAuthMiddleware(async (ctx) => {
            if (!options.requireVerification) return;
            const token = ctx.query?.token;
            const payload =
              typeof token === "string" ? await verifyJWT(token, ctx.context.secret) : null;
            // Better Auth answers bad tokens and email changes (a signed-in flow) itself.
            if (!payload || payload.updateTo || typeof payload.email !== "string") return;
            const row = await db
              .prepare(
                "SELECT u.id,u.email_verified AS verified,a.password FROM user u LEFT JOIN account a ON a.user_id=u.id AND a.provider_id='credential' WHERE lower(u.email)=? LIMIT 1",
              )
              .bind(payload.email.toLowerCase())
              .first<{ id: string; verified: number; password: string | null }>();
            if (!row || row.verified || !row.password) return;
            const cookie = ctx.getCookie(SIGNUP_PROOF_COOKIE);
            if (cookie && cookie.length <= 100) {
              const proof = await db
                .prepare("SELECT value FROM verification WHERE identifier=? AND expires_at>?")
                .bind(await proofKey(cookie), Date.now())
                .first<{ value: string }>();
              // The browser that chose this password: Better Auth verifies and signs in.
              if (proof?.value === (await binding(row.id, row.password))) return;
            }
            const now = Date.now();
            const contested = await db
              .prepare("SELECT 1 AS hit FROM verification WHERE identifier=? AND expires_at>?")
              .bind(contestedKey(row.id), now)
              .first();
            await db.batch([
              db
                .prepare(
                  "UPDATE user SET email_verified=1,updated_at=? WHERE id=? AND email_verified=0",
                )
                .bind(now, row.id),
              // Two signups chose passwords and this browser proves neither: the mailbox
              // owner sets one through password reset.
              ...(contested
                ? [
                    db
                      .prepare(
                        "UPDATE account SET password=NULL,updated_at=? WHERE user_id=? AND provider_id='credential' AND password=?",
                      )
                      .bind(now, row.id, row.password),
                    db
                      .prepare(
                        "UPDATE account_security SET epoch=epoch+1,changed_at=? WHERE user_id=? AND credential_pending IS NULL",
                      )
                      .bind(now, row.id),
                  ]
                : []),
              db.prepare("DELETE FROM verification WHERE identifier=?").bind(contestedKey(row.id)),
            ]);
            c.var.event.set({ verification: contested ? "confirmed_reset_required" : "confirmed" });
            const callbackURL = ctx.query?.callbackURL;
            if (typeof callbackURL === "string" && callbackURL) throw ctx.redirect(callbackURL);
            return ctx.json({ status: true, user: null });
          }),
        },
      ],
    },
  };
  return { plugin, record, replaceUnverified };
}
