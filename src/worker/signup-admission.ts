// Friends-and-family signup (ADR 0172): a shared friends code admits strangers, and
// the address name they choose is reserved with the new account. Checked before
// Better Auth's handler, whose generic duplicate response would otherwise hide a
// refusal: every answer here is the same whichever email address was typed.
import type { Context } from "hono";
import type { BetterAuthPlugin } from "better-auth";
import { constantTimeEqual } from "better-auth/crypto";
import { publicAlias } from "../core/contracts/onboarding.ts";
import { BETA_SURFACES } from "../core/product-surfaces.ts";
import type { AppBindings, AppEnv } from "./env.ts";
import { publicMailDomain, publicSignupEnabled } from "./public-mail.ts";

/** Development only, when `.dev.vars` sets no code. Hosted environments never fall back. */
export const LOCAL_SIGNUP_INVITE_CODE = "local-friends";
export const INVITE_CODE_REFUSED = "That friends code doesn't work.";
export const ADDRESS_TAKEN = "That address is taken. Try another name.";

/** People mistype case and paste spaces; neither should lock family out. */
function normalized(value: string) {
  return value.trim().toLowerCase();
}

/** The configured code, or null: hosted signup then admits no stranger (fails closed). */
export function signupInviteCode(env: AppBindings): string | null {
  const configured = normalized(env.SIGNUP_INVITE_CODE ?? "");
  if (configured) return configured;
  return env.APP_ENV === "development" ? LOCAL_SIGNUP_INVITE_CODE : null;
}

async function digest(value: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** Compares fixed-length digests in constant time, so timing reveals nothing about the code. */
export async function inviteCodeMatches(env: AppBindings, supplied: unknown) {
  const expected = signupInviteCode(env);
  if (!expected || typeof supplied !== "string" || supplied.length > 200) return false;
  const value = normalized(supplied);
  if (!value) return false;
  return constantTimeEqual(await digest(value), await digest(expected));
}

/** Public signup is open only with a code to check it against. */
export function publicSignupOpen(env: AppBindings) {
  return publicSignupEnabled(env) && signupInviteCode(env) !== null;
}

type SignUpBody = {
  email?: unknown;
  inviteCode?: unknown;
  localPart?: unknown;
  invitationId?: unknown;
  addressGrantId?: unknown;
};

/** An admin-authorized path needs no code: the installation owner, or a person holding
 * the id of their own pending address grant or owner-sponsored invitation (sent only to
 * their mailbox). */
async function authorizedWithoutCode(c: Context<AppEnv>, body: SignUpBody) {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email) return false;
  const owner = c.env.WORKSPACE_OWNER_EMAIL?.trim().toLowerCase();
  if (owner && email === owner) return true;
  if (typeof body.addressGrantId === "string" && body.addressGrantId.length <= 64) {
    const grant = await c.env.DB.prepare(
      "SELECT 1 AS ok FROM address_grant WHERE id=? AND email=? AND state='pending' AND expires_at>?",
    )
      .bind(body.addressGrantId, email, Date.now())
      .first<{ ok: number }>();
    if (grant) return true;
  }
  // Invitations are hidden in the friends beta (ADR 0186); a link then admits nobody.
  if (!BETA_SURFACES.invitations || !owner) return false;
  if (typeof body.invitationId !== "string" || body.invitationId.length > 64) return false;
  // Only an owner/admin of a workspace the installation owner belongs to brings people
  // in without a code, the private-workspace rule in auth.ts.
  const row = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM invitation i
     JOIN member m ON m.organization_id=i.organization_id AND m.user_id=i.inviter_id
     WHERE i.id=? AND lower(i.email)=? AND i.status='pending' AND i.expires_at>?
       AND (',' || replace(m.role,' ','') || ',' LIKE '%,owner,%' OR ',' || replace(m.role,' ','') || ',' LIKE '%,admin,%')
       AND EXISTS (SELECT 1 FROM member o JOIN user u ON u.id=o.user_id
         WHERE o.organization_id=i.organization_id AND lower(u.email)=?)`,
  )
    .bind(body.invitationId, email, Date.now(), owner)
    .first<{ ok: number }>();
  return Boolean(row);
}

function refusal(c: Context<AppEnv>, status: 403 | 409 | 422, code: string, message: string) {
  c.var.event.set({ signupRefused: code });
  // Better Auth's client reads top-level code/message; API clients read `error`.
  return {
    response: Response.json(
      { code, message, error: { code, message }, requestId: c.var.requestId },
      { status },
    ),
  };
}

/** A stranger needs the friends code; a named address must be valid and free. */
async function admit(c: Context<AppEnv>, request: Request) {
  const parsed: unknown = await request
    .clone()
    .json()
    .catch(() => null);
  const body = (parsed && typeof parsed === "object" ? parsed : {}) as SignUpBody;
  if (await authorizedWithoutCode(c, body)) return { address: null };
  if (!(await inviteCodeMatches(c.env, body.inviteCode)))
    return refusal(c, 403, "invite_code_invalid", INVITE_CODE_REFUSED);
  // Clients without the address field (the native app) choose it on first visit instead.
  if (body.localPart === undefined || body.localPart === null || body.localPart === "")
    return { address: null };
  const name = publicAlias.safeParse(body.localPart);
  if (!name.success)
    return refusal(
      c,
      422,
      "address_invalid",
      name.error.issues[0]?.message ?? "Choose another address.",
    );
  const address = `${name.data}@${publicMailDomain(c.env)!}`;
  const taken = await c.env.DB.prepare(
    "SELECT 1 AS taken FROM public_address_reservation WHERE address=? UNION ALL SELECT 1 FROM mailbox WHERE address=? LIMIT 1",
  )
    .bind(address, address)
    .first<{ taken: number }>();
  if (taken) return refusal(c, 409, "address_taken", ADDRESS_TAKEN);
  return { address };
}

/**
 * Admits `POST /sign-up/email` while public signup is enabled. Registered right after
 * the human check, so guessing the code costs a solved Turnstile, and before Better
 * Auth's handler, so every answer is the same whichever email was typed. The admitted
 * address is handed to the user-creation hook, which reserves it for the new account.
 */
export function signupAdmissionPlugin(c: Context<AppEnv>): BetterAuthPlugin {
  return {
    id: "signup-admission",
    async onRequest(request) {
      if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/sign-up/email"))
        return;
      if (!publicSignupEnabled(c.env)) return;
      const result = await admit(c, request);
      if ("response" in result) return result;
      c.set("signupAdmission", result);
    },
  };
}

/** Called by the user-creation hook. A name claimed in the instant since admission
 * leaves the account without a reservation; the app then asks for another name. */
export async function reserveSignupAddress(db: D1Database, address: string, userId: string) {
  await db
    .prepare(
      "INSERT INTO public_address_reservation(address,user_id,created_at) SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM mailbox WHERE address=?) ON CONFLICT DO NOTHING",
    )
    .bind(address, userId, Date.now(), address)
    .run();
}
