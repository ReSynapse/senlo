import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { APIError } from "better-auth/api";
import { generateRandomString } from "better-auth/crypto";
import type { AppEnv } from "./env.ts";
import {
  PASSKEY_LIMIT,
  type AccountPasskey,
  type PasskeyAssertion,
  type PasskeyAttestation,
  type PasskeyCreationOptions,
  type PasskeyRequestOptions,
} from "../core/contracts/account-security.ts";
import {
  actorAssured,
  adoptSession,
  budget,
  candidateSession,
  CEREMONY_MS,
  encrypt,
  enrollmentEligibility,
  factorEligibility,
  factorMethod,
  factorUsable,
  freshCodes,
  OWN_SECURITY_CHANGE,
  protectionConflict,
  readAccountSecurity,
  repairReady,
  requireCurrentEnvironment,
  requirePrimary,
  securityActor,
  securityBatch,
  securityDigest,
  storedRecoveryCodes,
  verifyPrimary,
  type FactorMethod,
  type FactorProof,
  type SecurityActor,
} from "./account-security.ts";
import { admitSecurityOperation } from "./account-security-admission.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import { AccountProtectionError } from "./account-security-error.ts";
import { erasureEntry } from "./erasure-journal.ts";
import { ACCOUNT_SUSPENDED } from "./operator-restrictions.ts";
import {
  dummyCredential,
  fromBase64Url,
  randomChallenge,
  relyingParty,
  toBase64Url,
  verifyAssertion,
  verifyRegistration,
  WebAuthnError,
} from "./webauthn.ts";

/**
 * Passkeys and security keys (ADR 0234). A WebAuthn credential is another way to
 * prove the account's factor: it uses the same factor row, epochs, session
 * promotion, budgets and action proofs as the authenticator app. A credential
 * that verifies its user can also sign in on its own.
 */
type Ctx = Context<AppEnv>;
type ChallengeKind = "register" | "assert" | "sign-in";
interface Challenge {
  kind: ChallengeKind;
  challenge: string;
  userId: string | null;
  sessionId: string | null;
  /** What the ceremony is for: a pending enrollment or an action digest. */
  context: string;
}
interface PasskeyRow {
  id: string;
  user_id: string;
  credential_id: string;
  public_key: string;
  counter: number;
  backup_eligible: number;
  backed_up: number;
  user_verifying: number;
  transports: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

/** Challenges live in Better Auth's expiring verification store, like the
 * sign-in throttle. Each is random, short-lived and deleted by its first use. */
const CHALLENGE = "senlo:passkey-challenge";
const CHALLENGE_MS = 5 * 60_000;
const unverified = () =>
  new AccountProtectionError(
    "security_conflict",
    "The passkey or security key could not be verified. Start again.",
    409,
  );
/** One answer for every refused passkey sign-in, so it names no account. */
const signInRefused = () =>
  new AccountProtectionError(
    "passkey_sign_in_failed",
    "This passkey could not sign in. Sign in with your password instead.",
  );

async function issueChallenge(c: Ctx, value: Omit<Challenge, "challenge">) {
  const db = c.var.accountSecurityDB,
    id = crypto.randomUUID(),
    challenge = randomChallenge();
  await db.batch([
    // Abandoned ceremonies leave rows behind; clear a bounded number each time.
    db
      .prepare(
        `DELETE FROM verification WHERE id IN (SELECT id FROM verification WHERE identifier=? AND expires_at<=${SECURITY_NOW_SQL} LIMIT 64)`,
      )
      .bind(CHALLENGE),
    db
      .prepare(
        `INSERT INTO verification(id,identifier,value,expires_at,created_at,updated_at) VALUES(?,?,?,${SECURITY_NOW_SQL}+?,${SECURITY_NOW_SQL},${SECURITY_NOW_SQL})`,
      )
      .bind(id, CHALLENGE, JSON.stringify({ ...value, challenge }), CHALLENGE_MS),
  ]);
  return { id, challenge };
}
/** Deletes the challenge before anything is verified, so a failed or repeated
 * attempt cannot use it again. */
async function consumeChallenge(c: Ctx, id: string, expected: Omit<Challenge, "challenge">) {
  const row = await c.var.accountSecurityDB
    .prepare(
      `DELETE FROM verification WHERE id=? AND identifier=? AND expires_at>${SECURITY_NOW_SQL} RETURNING value`,
    )
    .bind(id, CHALLENGE)
    .first<{ value: string }>();
  if (!row) throw unverified();
  let stored: Challenge;
  try {
    stored = JSON.parse(row.value) as Challenge;
  } catch {
    throw unverified();
  }
  if (
    stored.kind !== expected.kind ||
    stored.userId !== expected.userId ||
    stored.sessionId !== expected.sessionId ||
    stored.context !== expected.context ||
    typeof stored.challenge !== "string"
  )
    throw unverified();
  return stored.challenge;
}
function party(c: Ctx) {
  try {
    return relyingParty(c.env, c.req.url);
  } catch {
    throw new AccountProtectionError(
      "account_protection_required",
      "Passkeys are unavailable here. Contact the operator.",
    );
  }
}
/** Refusals record only the failed check, never a credential, key or challenge. */
async function checked<T>(c: Ctx, action: string, work: () => Promise<T>, refusal = unverified) {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof WebAuthnError)) throw error;
    c.var.event.set({
      securityAction: action,
      securityOutcome: "refused",
      securityReason: error.reason,
    });
    throw refusal();
  }
}
function descriptor(row: Pick<PasskeyRow, "credential_id" | "transports">) {
  let transports: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.transports);
    if (Array.isArray(parsed)) transports = parsed.filter((v) => typeof v === "string");
  } catch {
    /* an unreadable hint is only a hint */
  }
  return {
    type: "public-key" as const,
    id: row.credential_id,
    ...(transports.length ? { transports } : {}),
  };
}
function shape(row: PasskeyRow): AccountPasskey {
  return {
    id: row.id,
    name: row.name,
    createdAt: new Date(row.created_at).toISOString(),
    lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at).toISOString(),
    synced: row.backup_eligible === 1,
    signsIn: row.user_verifying === 1,
  };
}
async function passkeysOf(c: Ctx, userId: string) {
  const result = await c.var.accountSecurityDB
    .prepare("SELECT * FROM account_passkey WHERE user_id=? ORDER BY created_at,id LIMIT ?")
    .bind(userId, PASSKEY_LIMIT)
    .all<PasskeyRow>();
  return result.results;
}
export async function listPasskeys(c: Ctx) {
  return { passkeys: (await passkeysOf(c, c.var.session!.user.id)).map(shape) };
}

/** Whether a registration enrolls the account (first factor, or the replacement
 * after an offline code) or adds a key to an account that already has a factor. */
function enrolls(a: SecurityActor) {
  requireCurrentEnvironment(a);
  if (!a.emailVerified)
    throw new AccountProtectionError(
      "primary_required",
      "Confirm your email address before adding a passkey.",
    );
  const repair = repairReady(a);
  if (a.security.factor_replacement_required === 1 && !repair)
    throw new AccountProtectionError(
      "account_protection_required",
      "Use an unused offline recovery code before replacing your sign-in protection.",
    );
  const enrolling = !a.factor?.secret || repair;
  if (!enrolling && !actorAssured(a))
    throw new AccountProtectionError(
      "account_protection_required",
      "Complete account protection before adding a passkey.",
    );
  return enrolling;
}
/** What an existing key's assertion is bound to when it approves adding a key. */
const ADD_KEY = securityDigest("senlo-passkey-purpose\nadd-key");

/**
 * Starts adding a key. A key that verifies its user signs in alone and survives
 * a password reset, so adding one never rides on an earlier sign-in or approval:
 * this request carries a proof made for it (ADR 0234).
 *
 * - No factor yet (or replacement after a recovery code): the account password,
 *   checked here. It also starts enrollment and returns the recovery codes.
 * - A factor exists: a new authenticator code, or an existing key's assertion
 *   whose challenge was issued for the purpose `add-key`.
 *
 * Only then is the registration challenge issued; it is the approval, bound to
 * this session, single-use and five minutes long.
 */
export async function startPasskeyRegistration(
  c: Ctx,
  input: {
    password?: string;
    code?: string;
    passkey?: { challengeId: string; credential: PasskeyAssertion };
  },
) {
  let a = await securityActor(c);
  const enrolling = enrolls(a),
    user = c.var.session!.user,
    rp = party(c),
    db = c.var.accountSecurityDB,
    existing = await passkeysOf(c, a.userId);
  if (existing.length >= PASSKEY_LIMIT)
    throw new AccountProtectionError(
      "passkey_limit",
      `An account can hold ${PASSKEY_LIMIT} passkeys and security keys. Remove one first.`,
      409,
    );
  let context = "",
    recoveryCodes: string[] | undefined;
  if (enrolling) {
    if (!input.password)
      throw new AccountProtectionError(
        "primary_required",
        "Enter your password to set up a passkey.",
      );
    const credential = await db
      .prepare(
        "SELECT 1 AS ok FROM account WHERE user_id=? AND provider_id='credential' AND password IS NOT NULL",
      )
      .bind(a.userId)
      .first();
    // Single sign-on returns in a new session, so it cannot prove this request.
    if (!credential)
      throw new AccountProtectionError(
        "passkey_needs_password",
        "This account has no password. Set up an authenticator app first; then add a passkey with its code.",
      );
    // Charges the verification budget and records primary evidence for this session.
    await verifyPrimary(c, input.password);
    a = await securityActor(c);
    // The same pending slot and admission as authenticator setup. Its key is
    // generated but never returned, so no authenticator app can hold it.
    const eligibility = enrollmentEligibility(a);
    await admitSecurityOperation(c, a, "enrollment", eligibility);
    recoveryCodes = freshCodes();
    context = crypto.randomUUID();
    await securityBatch(
      c,
      a,
      [
        db
          .prepare(
            "INSERT INTO account_factor(user_id,security_generation,pending_id,pending_session_id,pending_secret,pending_recovery_codes,pending_expires_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET pending_id=excluded.pending_id,pending_session_id=excluded.pending_session_id,pending_secret=excluded.pending_secret,pending_recovery_codes=excluded.pending_recovery_codes,pending_expires_at=excluded.pending_expires_at",
          )
          .bind(
            a.userId,
            a.generation,
            context,
            a.sessionId,
            await encrypt(c, generateRandomString(32)),
            await storedRecoveryCodes(c, a.userId, recoveryCodes),
            Date.now() + CEREMONY_MS,
          ),
      ],
      eligibility.sql,
      eligibility.params,
    );
  } else {
    const proof: FactorProof | undefined =
      input.code ?? (input.passkey ? passkeyFactor(c, input.passkey, await ADD_KEY) : undefined);
    if (!proof || !a.factor?.secret || !factorUsable(a))
      throw new AccountProtectionError(
        "mfa_step_up_required",
        "Confirm with a new authenticator code or an existing key to add this one.",
      );
    await budget(c, a);
    // The code or assertion is consumed here, for this request only. It neither
    // uses nor refreshes the recent-factor window.
    const method = await factorMethod(c, a, proof),
      assured = factorEligibility(a, false);
    await securityBatch(
      c,
      a,
      method.statements,
      `EXISTS(SELECT 1 FROM account_security WHERE user_id=? AND factor_replacement_required=0) AND EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND security_generation=? AND generation=? AND secret IS NOT NULL) AND (${method.condition}) AND (${assured.sql})`,
      [a.userId, a.userId, a.generation, a.factor.generation, ...method.params, ...assured.params],
    );
  }
  const issued = await issueChallenge(c, {
    kind: "register",
    userId: a.userId,
    sessionId: a.sessionId,
    context,
  });
  const options: PasskeyCreationOptions = {
    rp: { id: rp.id, name: c.env.PRODUCT_DISPLAY_NAME || c.env.PRODUCT_NAME || rp.id },
    user: {
      id: toBase64Url(new TextEncoder().encode(a.userId)),
      name: user.email,
      displayName: user.name || user.email,
    },
    challenge: issued.challenge,
    pubKeyCredParams: [
      { type: "public-key", alg: -7 },
      { type: "public-key", alg: -257 },
    ],
    timeout: CHALLENGE_MS,
    attestation: "none",
    authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    excludeCredentials: existing.map(descriptor),
  };
  c.var.event.set({ securityAction: "passkey_registration_started", securityOutcome: "confirmed" });
  return { challengeId: issued.id, options, ...(recoveryCodes ? { recoveryCodes } : {}) };
}

/** Stores the key the device just created. The registration challenge is the
 * approval `startPasskeyRegistration` issued for this session. */
export async function finishPasskeyRegistration(
  c: Ctx,
  input: {
    challengeId: string;
    name: string;
    credential: PasskeyAttestation;
    recoverySaved?: true;
  },
) {
  const a = await securityActor(c),
    enrolling = enrolls(a),
    db = c.var.accountSecurityDB;
  if (enrolling) requirePrimary(a);
  const f = a.factor;
  if (
    enrolling &&
    (input.recoverySaved !== true ||
      !f?.pending_id ||
      !f.pending_secret ||
      !f.pending_recovery_codes ||
      f.pending_session_id !== a.sessionId ||
      (f.pending_expires_at ?? 0) <= Date.now())
  )
    throw protectionConflict();
  // No budget charge here: the start that issued this single-use challenge was
  // charged, and an attestation holds nothing to guess.
  const challenge = await consumeChallenge(c, input.challengeId, {
    kind: "register",
    userId: a.userId,
    sessionId: a.sessionId,
    context: enrolling ? f!.pending_id! : "",
  });
  const rp = party(c);
  const registered = await checked(c, "passkey_registration", () =>
    verifyRegistration({ response: input.credential, challenge, party: rp }),
  );
  const id = crypto.randomUUID(),
    now = Date.now();
  const insert = db
    .prepare(
      "INSERT INTO account_passkey(id,user_id,credential_id,public_key,counter,backup_eligible,backed_up,user_verifying,transports,name,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    )
    .bind(
      id,
      a.userId,
      registered.credentialId,
      registered.publicKey,
      registered.counter,
      registered.backupEligible ? 1 : 0,
      registered.backedUp ? 1 : 0,
      registered.userVerified ? 1 : 0,
      JSON.stringify(input.credential.transports ?? []),
      input.name,
      now,
    );
  // A credential ID belongs to one account; the unique index is the final word.
  const fresh = `NOT EXISTS(SELECT 1 FROM account_passkey WHERE credential_id=?) AND (SELECT count(*) FROM account_passkey WHERE user_id=?)<${PASSKEY_LIMIT}`,
    freshParams = [registered.credentialId, a.userId];
  if (!enrolling) {
    const assured = factorEligibility(a, false);
    // A first key has nothing to review yet; later keys leave a pending review alone.
    const firstKey = db
      .prepare(
        "UPDATE account_security SET passkey_reviewed_at=? WHERE user_id=? AND NOT EXISTS(SELECT 1 FROM account_passkey WHERE user_id=?)",
      )
      .bind(now, a.userId, a.userId);
    await securityBatch(c, a, [firstKey, insert], `${fresh} AND (${assured.sql})`, [
      ...freshParams,
      ...assured.params,
    ]);
    await c.var.accountSecurityNotice("passkey_added", a.userId, a.security.epoch, {
      name: input.name,
      at: now,
    });
  } else {
    const eligibility = enrollmentEligibility(a),
      next = await candidateSession(c, a);
    try {
      await securityBatch(
        c,
        a,
        [
          db
            .prepare(
              // Enrollment starts with no keys, so there is nothing to review yet.
              "UPDATE account_security SET epoch=epoch+1,changed_at=?,factor_replacement_required=0,required=1,passkey_reviewed_at=? WHERE user_id=?",
            )
            .bind(now, now, a.userId),
          // The pending key becomes the account's key without ever being shown.
          db
            .prepare(
              "UPDATE account_factor SET security_generation=?,generation=generation+1,secret=pending_secret,recovery_codes=pending_recovery_codes,last_step=-1,totp_unissued=1,pending_id=NULL,pending_session_id=NULL,pending_secret=NULL,pending_recovery_codes=NULL,pending_expires_at=NULL WHERE user_id=?",
            )
            .bind(a.generation, a.userId),
          insert,
          db
            .prepare(
              "INSERT INTO account_session_protection(session_id,user_id,security_generation,epoch,primary_at,primary_kind,factor_at,factor_generation,attempts_at,attempts,enrollment_start_tat,proof_mint_tat) SELECT ?,?,?,s.epoch,p.primary_at,p.primary_kind,?,f.generation,p.attempts_at,p.attempts,p.enrollment_start_tat,p.proof_mint_tat FROM account_security s JOIN account_factor f ON f.user_id=s.user_id JOIN account_session_protection p ON p.user_id=s.user_id AND p.session_id=? WHERE s.user_id=?",
            )
            .bind(next.id, a.userId, a.generation, now, a.sessionId, a.userId),
          db.prepare("DELETE FROM oauth_consent WHERE user_id=?").bind(a.userId),
          db.prepare("DELETE FROM oauth_access_token WHERE user_id=?").bind(a.userId),
          db.prepare("DELETE FROM oauth_refresh_token WHERE user_id=?").bind(a.userId),
          db.prepare("DELETE FROM session WHERE user_id=? AND id<>?").bind(a.userId, next.id),
        ],
        `EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND pending_id=? AND pending_session_id=? AND pending_secret=? AND pending_expires_at>${SECURITY_NOW_SQL} AND generation=?) AND (${eligibility.sql}) AND ${fresh}`,
        [
          a.userId,
          f!.pending_id,
          a.sessionId,
          f!.pending_secret,
          f!.generation,
          ...eligibility.params,
          ...freshParams,
        ],
        erasureEntry("factor_changed", { userId: a.userId }, now),
      );
      await c.var.accountSecurityNotice("factor_enrolled", a.userId, a.security.epoch + 1, {
        name: input.name,
        at: now,
      });
      await adoptSession(c, next.id, next.token);
    } catch (error) {
      await db
        .prepare(
          "DELETE FROM session WHERE id=? AND NOT EXISTS(SELECT 1 FROM account_session_protection WHERE session_id=?)",
        )
        .bind(next.id, next.id)
        .run();
      throw error;
    }
  }
  c.var.event.set({
    securityAction: enrolling ? "factor_enrolled" : "passkey_added",
    securityOutcome: "confirmed",
  });
  const row = await db
    .prepare("SELECT * FROM account_passkey WHERE id=? AND user_id=?")
    .bind(id, a.userId)
    .first<PasskeyRow>();
  if (!row) throw protectionConflict();
  return { passkey: shape(row), status: await readAccountSecurity(c) };
}

/** "These are all mine." Keys survive a password reset and a sign-out of every
 * session, so afterwards the app asks once. Only a session that proved the
 * current password (or single sign-on) after that change may answer: a session
 * a key signed in could be the very key in question. */
export async function confirmPasskeyReview(c: Ctx) {
  const a = await securityActor(c),
    now = Date.now();
  const proven =
    a.protection?.primary_at &&
    a.protection.primary_kind !== "passkey" &&
    a.protection.primary_at > a.security.changed_at;
  if (!proven)
    throw new AccountProtectionError(
      "primary_required",
      "Sign in with your password to confirm these keys.",
    );
  await securityBatch(
    c,
    a,
    [
      c.var.accountSecurityDB
        .prepare("UPDATE account_security SET passkey_reviewed_at=? WHERE user_id=?")
        .bind(now, a.userId),
    ],
    "EXISTS(SELECT 1 FROM account_session_protection p JOIN account_security u ON u.user_id=p.user_id WHERE p.session_id=? AND p.user_id=? AND p.primary_kind IN ('password','sso') AND p.primary_at>u.changed_at)",
    [a.sessionId, a.userId],
  );
  c.var.event.set({ securityAction: "passkey_review", securityOutcome: "confirmed" });
  return readAccountSecurity(c);
}

export async function renamePasskey(c: Ctx, id: string, name: string) {
  const a = await securityActor(c),
    db = c.var.accountSecurityDB;
  await securityBatch(
    c,
    a,
    [
      db
        .prepare("UPDATE account_passkey SET name=? WHERE id=? AND user_id=?")
        .bind(name, id, a.userId),
    ],
    "EXISTS(SELECT 1 FROM account_passkey WHERE id=? AND user_id=?)",
    [id, a.userId],
  );
  const row = await db
    .prepare("SELECT * FROM account_passkey WHERE id=? AND user_id=?")
    .bind(id, a.userId)
    .first<PasskeyRow>();
  if (!row) throw protectionConflict();
  return { passkey: shape(row) };
}

/** Removal ends every other session and agent grant: a key is usually removed
 * because it is lost, and what it signed in must not outlive it. */
export async function removePasskey(c: Ctx, id: string) {
  const a = await securityActor(c),
    db = c.var.accountSecurityDB,
    now = Date.now();
  const existing = await passkeysOf(c, a.userId);
  const target = existing.find((row) => row.id === id);
  if (!target) throw new HTTPException(404, { message: "Passkey not found." });
  if (a.factor?.totp_unissued && existing.length === 1)
    throw new AccountProtectionError(
      "last_factor",
      "This is your only sign-in protection. Add another passkey or an authenticator app first.",
      409,
    );
  await securityBatch(
    c,
    a,
    [
      db.prepare("DELETE FROM account_passkey WHERE id=? AND user_id=?").bind(id, a.userId),
      db
        .prepare(
          `UPDATE account_security SET epoch=epoch+1,changed_at=?,${OWN_SECURITY_CHANGE} WHERE user_id=?`,
        )
        .bind(now, now, a.userId),
      db
        .prepare(
          "UPDATE account_session_protection SET epoch=epoch+1 WHERE session_id=? AND user_id=?",
        )
        .bind(a.sessionId, a.userId),
      db.prepare("DELETE FROM oauth_consent WHERE user_id=?").bind(a.userId),
      db.prepare("DELETE FROM oauth_access_token WHERE user_id=?").bind(a.userId),
      db.prepare("DELETE FROM oauth_refresh_token WHERE user_id=?").bind(a.userId),
      db.prepare("DELETE FROM session WHERE user_id=? AND id<>?").bind(a.userId, a.sessionId),
    ],
    // The last factor of an account without an authenticator app stays.
    "EXISTS(SELECT 1 FROM account_passkey WHERE id=? AND user_id=?) AND (EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND totp_unissued=0) OR (SELECT count(*) FROM account_passkey WHERE user_id=?)>1)",
    [id, a.userId, a.userId, a.userId],
    erasureEntry("passkey_removed", { userId: a.userId, subjects: [id] }, now),
  );
  await c.var.accountSecurityNotice("passkey_removed", a.userId, a.security.epoch + 1, {
    name: target.name,
    at: now,
  });
  c.var.event.set({ securityAction: "passkey_removed", securityOutcome: "confirmed" });
  return { removed: true as const, status: await readAccountSecurity(c) };
}

/** Binds an approval challenge to the action it approves. */
function actionContext(action?: { method: string; path: string; bodySha256: string }) {
  return action
    ? securityDigest(`senlo-passkey-action\n${action.method}\n${action.path}\n${action.bodySha256}`)
    : Promise.resolve("");
}
function requestOptions(
  c: Ctx,
  challenge: string,
  userVerification: "required" | "preferred",
  allow: PasskeyRow[],
): PasskeyRequestOptions {
  return {
    challenge,
    rpId: party(c).id,
    timeout: CHALLENGE_MS,
    userVerification,
    allowCredentials: allow.map(descriptor),
  };
}

/** A challenge for the signed-in account's own keys, as a second step after the
 * password or to approve one action. */
export async function startPasskeyAssertion(
  c: Ctx,
  action?: { method: string; path: string; bodySha256: string },
  purpose?: "add-key",
) {
  const a = await securityActor(c);
  // The same admission as the proof itself, so nobody is prompted for a key the
  // server would then refuse.
  if (actorAssured(a)) requireCurrentEnvironment(a);
  else requirePrimary(a);
  if (!factorUsable(a)) throw protectionConflict();
  const keys = await passkeysOf(c, a.userId);
  if (!keys.length)
    throw new AccountProtectionError(
      "security_conflict",
      "This account has no passkey or security key.",
      409,
    );
  const issued = await issueChallenge(c, {
    kind: "assert",
    userId: a.userId,
    sessionId: a.sessionId,
    context: purpose ? await ADD_KEY : await actionContext(action),
  });
  return {
    challengeId: issued.id,
    options: requestOptions(c, issued.challenge, "preferred", keys),
  };
}

function usedStatement(db: D1Database, row: PasskeyRow, counter: number, backedUp: boolean) {
  return {
    statement: db
      .prepare(
        "UPDATE account_passkey SET counter=?,backed_up=?,last_used_at=? WHERE id=? AND user_id=?",
      )
      .bind(counter, backedUp ? 1 : 0, Date.now(), row.id, row.user_id),
    // The counter this assertion was checked against is still the stored one.
    condition:
      "EXISTS(SELECT 1 FROM account_passkey WHERE id=? AND user_id=? AND counter=? AND public_key=?)",
    params: [row.id, row.user_id, row.counter, row.public_key] as unknown[],
  };
}

/** The passkey or security key form of a factor proof, for `verifyFactor` and
 * `authorizeAction`. */
export function passkeyFactor(
  c: Ctx,
  input: { challengeId: string; credential: PasskeyAssertion },
  /** The action being approved, or the digest of another bound purpose. */
  bound?: { method: string; path: string; bodySha256: string } | string,
) {
  return async (a: SecurityActor): Promise<FactorMethod> => {
    const challenge = await consumeChallenge(c, input.challengeId, {
      kind: "assert",
      userId: a.userId,
      sessionId: a.sessionId,
      context: typeof bound === "string" ? bound : await actionContext(bound),
    });
    const row = await c.var.accountSecurityDB
      .prepare("SELECT * FROM account_passkey WHERE credential_id=? AND user_id=?")
      .bind(input.credential.id, a.userId)
      .first<PasskeyRow>();
    if (!row) throw unverified();
    const rp = party(c);
    const verified = await checked(c, "passkey_verification", () =>
      verifyAssertion({
        response: input.credential,
        challenge,
        party: rp,
        credential: {
          publicKey: row.public_key,
          counter: row.counter,
          backupEligible: row.backup_eligible === 1,
        },
        requireUserVerification: false,
      }),
    );
    const used = usedStatement(c.var.accountSecurityDB, row, verified.counter, verified.backedUp);
    return {
      statements: [used.statement],
      condition: used.condition,
      params: used.params,
      primary: verified.userVerified,
    };
  };
}

/** The sign-in challenge belongs to the browser that asked for it: a nonce in
 * an httpOnly, same-site cookie must come back with the assertion. */
const SIGN_IN_COOKIE = "senlo_passkey_sign_in";
const SIGN_IN_PATH = "/api/account-security/passkeys/sign-in";
const signInContext = (nonce: string | undefined) =>
  securityDigest(`senlo-passkey-sign-in\n${nonce ?? ""}`);

/** Signed out: the browser offers whichever passkeys it holds for this site. */
export async function startPasskeySignIn(c: Ctx) {
  const rp = party(c),
    nonce = randomChallenge();
  const issued = await issueChallenge(c, {
    kind: "sign-in",
    userId: null,
    sessionId: null,
    context: await signInContext(nonce),
  });
  setCookie(c, SIGN_IN_COOKIE, nonce, {
    httpOnly: true,
    sameSite: "Strict",
    secure: rp.origin.startsWith("https:"),
    path: SIGN_IN_PATH,
    maxAge: CHALLENGE_MS / 1000,
  });
  return { challengeId: issued.id, options: requestOptions(c, issued.challenge, "required", []) };
}

/** A passkey that verified its user is possession plus the person: it signs in
 * with primary and factor evidence for the new session, recorded like a
 * password followed by the authenticator. */
export async function finishPasskeySignIn(
  c: Ctx,
  input: { challengeId: string; credential: PasskeyAssertion },
) {
  const db = c.var.accountSecurityDB,
    nonce = getCookie(c, SIGN_IN_COOKIE);
  deleteCookie(c, SIGN_IN_COOKIE, { path: SIGN_IN_PATH });
  const refuse = () => {
    c.var.event.set({ securityAction: "passkey_sign_in", securityOutcome: "refused" });
    return signInRefused();
  };
  const challenge = await consumeChallenge(c, input.challengeId, {
    kind: "sign-in",
    userId: null,
    sessionId: null,
    context: nonce ? await signInContext(nonce) : "",
  }).catch((error) => {
    if (error instanceof AccountProtectionError) throw refuse();
    throw error;
  });
  const found = await db
    .prepare(
      "SELECT p.*,u.email_verified AS email_verified FROM account_passkey p JOIN user u ON u.id=p.user_id WHERE p.credential_id=?",
    )
    .bind(input.credential.id)
    .first<PasskeyRow & { email_verified: number }>();
  const rp = party(c);
  // A discoverable credential always returns the account it was created for;
  // sign-in requires it and it must be the credential's owner.
  let handle = "";
  try {
    if (input.credential.userHandle)
      handle = new TextDecoder().decode(fromBase64Url(input.credential.userHandle));
  } catch {
    /* an undecodable handle matches no account */
  }
  const row = found && found.email_verified && handle === found.user_id ? found : null;
  // An unknown credential is verified against a key nobody holds, so both cases
  // decode and check a signature before the same refusal.
  const verified = await checked(
    c,
    "passkey_sign_in",
    async () =>
      verifyAssertion({
        response: input.credential,
        challenge,
        party: rp,
        credential: row
          ? {
              publicKey: row.public_key,
              counter: row.counter,
              backupEligible: row.backup_eligible === 1,
            }
          : await dummyCredential(),
        requireUserVerification: true,
      }),
    signInRefused,
  );
  if (!row) throw refuse();
  // Better Auth creates the session, so suspension, the active workspace and
  // the protection row are handled as for every other sign-in.
  const created = await c.var.auth.api
    .passkeySession({ body: { userId: row.user_id } })
    .catch((error: unknown) => {
      // The session hooks refuse a suspended account on every sign-in path.
      if (error instanceof APIError && error.body?.code === "ACCOUNT_SUSPENDED")
        throw new AccountProtectionError("account_suspended", ACCOUNT_SUSPENDED);
      throw error;
    });
  const remove = () =>
    db.prepare("DELETE FROM session WHERE id=? AND user_id=?").bind(created.id, row.user_id).run();
  try {
    c.set("session", created.value);
    const a = await securityActor(c);
    requireCurrentEnvironment(a);
    if (!a.factor?.secret || !factorUsable(a)) throw signInRefused();
    const used = usedStatement(db, row, verified.counter, verified.backedUp),
      now = Date.now();
    await securityBatch(
      c,
      a,
      [
        used.statement,
        db
          .prepare(
            "UPDATE account_session_protection SET epoch=?,security_generation=?,primary_at=?,primary_kind='passkey',factor_at=?,factor_generation=?,recovery_until=NULL WHERE session_id=? AND user_id=?",
          )
          .bind(
            a.security.epoch,
            a.generation,
            now,
            now,
            a.factor.generation,
            a.sessionId,
            a.userId,
          ),
      ],
      `EXISTS(SELECT 1 FROM account_security WHERE user_id=? AND factor_replacement_required=0) AND EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND security_generation=? AND generation=? AND secret IS NOT NULL) AND ${used.condition}`,
      [a.userId, a.userId, a.generation, a.factor.generation, ...used.params],
    );
    await adoptSession(c, created.id, created.token);
  } catch (error) {
    c.set("session", null);
    await remove();
    throw error;
  }
  c.var.event.set({ securityAction: "passkey_sign_in", securityOutcome: "confirmed" });
  return { signedIn: true as const };
}
