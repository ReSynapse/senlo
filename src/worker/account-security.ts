import {
  erasureEntry,
  flushAfterCommit,
  journalStatement,
  type ErasureEntry,
} from "./erasure-journal.ts";
import type { Context } from "hono";
import { sharesKeyMaterial } from "./key-ring.ts";
import { createOTP } from "@better-auth/utils/otp";
import {
  constantTimeEqual,
  generateRandomString,
  symmetricDecrypt,
  symmetricEncrypt,
} from "better-auth/crypto";
import type { AppEnv } from "./env.ts";
import type { AccountSecurityStatus } from "../core/contracts/account-security.ts";
import { admissionSql, createSecurityScope } from "./account-security-guard.ts";
import { AccountProtectionError } from "./account-security-error.ts";
import { SECURITY_NOW_SQL } from "./account-security-clock.ts";
import { admitSecurityOperation, chargeVerificationAttempt } from "./account-security-admission.ts";
import { termsRequirement } from "./terms.ts";
import { accountSuspended, unrestrictedSql } from "./operator-restrictions.ts";

const suspendedColumn = `NOT ${unrestrictedSql("account_suspension", "s.user_id")}`;

export const RECENT_FACTOR_MS = 5 * 60_000;
/** For an `account_security` update the person made with their own fresh factor:
 * it does not ask them to review their passkeys, and a review already pending
 * stays pending. Binds the change time once more (ADR 0234). */
export const OWN_SECURITY_CHANGE =
  "passkey_reviewed_at=CASE WHEN changed_at>passkey_reviewed_at THEN passkey_reviewed_at ELSE ? END";
export const CEREMONY_MS = 10 * 60_000;
export const LOCAL_SECURITY_GENERATION = "local-development-v1";
type Ctx = Context<AppEnv>;
type Security = {
  user_id: string;
  epoch: number;
  changed_at: number;
  required: number;
  operator_blocked: number;
  factor_replacement_required: number;
  credential_pending: string | null;
  passkey_reviewed_at: number;
};
type Factor = {
  user_id: string;
  security_generation: string;
  generation: number;
  secret: string | null;
  recovery_codes: string | null;
  last_step: number;
  totp_unissued: number;
  pending_id: string | null;
  pending_session_id: string | null;
  pending_secret: string | null;
  pending_recovery_codes: string | null;
  pending_expires_at: number | null;
};
type Protection = {
  session_id: string;
  user_id: string;
  security_generation: string;
  epoch: number;
  primary_at: number | null;
  primary_kind: string | null;
  factor_at: number | null;
  factor_generation: number | null;
  recovery_until: number | null;
};
export type SecurityActor = {
  userId: string;
  sessionId: string;
  security: Security;
  factor: Factor | null;
  protection: Protection | null;
  generation: string;
  environmentCurrent: boolean;
  mandatory: boolean;
  emailVerified: boolean;
  /** The guard's final admission predicate, evaluated in the actor read itself. */
  admitted?: boolean;
};
export interface PrimaryEvidence {
  userId: string;
  epoch: number;
  kind: "password" | "sso";
  at: number;
  generation: string;
}
export const protectionConflict = () =>
  new AccountProtectionError(
    "security_conflict",
    "Security changed or this code was already used. Refresh security status before retrying.",
    409,
  );
export function securityGeneration(env: AppEnv["Bindings"]) {
  return (
    env.AUTH_SECURITY_GENERATION || (env.APP_ENV === "development" ? LOCAL_SECURITY_GENERATION : "")
  );
}
export async function securityDigest(bytes: Uint8Array | string) {
  const input = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(input)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
function key(c: Ctx) {
  return factorKey(c.env);
}
function factorKey(env: AppEnv["Bindings"]) {
  const value =
    env.ACCOUNT_FACTOR_KEY || (env.APP_ENV === "development" ? env.BETTER_AUTH_SECRET : "");
  if (
    value.length < 32 ||
    (env.APP_ENV !== "development" &&
      [env.BETTER_AUTH_SECRET, env.NOTION_TOKEN_KEY].some((other) =>
        sharesKeyMaterial(value, other),
      ))
  )
    throw new AccountProtectionError(
      "account_protection_required",
      "Account protection is unavailable. Contact the operator.",
    );
  return value;
}
export async function validateFactorKey(env: AppEnv["Bindings"], encrypted?: string | null) {
  const value = factorKey(env);
  if (encrypted)
    try {
      await symmetricDecrypt({ key: value, data: encrypted });
    } catch {
      throw new AccountProtectionError(
        "account_protection_required",
        "Account protection is unavailable. Contact the operator.",
      );
    }
}
/** Offline operator primitive. Never updates or rebinds an existing environment. */
export async function initializeAccountSecurityEnvironment(db: D1Database, generation: string) {
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(generation)) throw new Error("security_generation_invalid");
  await db
    .prepare(
      "INSERT INTO account_security_environment(id,generation) VALUES('primary',?) ON CONFLICT(id) DO NOTHING",
    )
    .bind(generation)
    .run();
  const row = await db
    .prepare("SELECT generation FROM account_security_environment WHERE id='primary'")
    .first<{ generation: string }>();
  if (row?.generation !== generation) throw new Error("security_environment_already_bound");
}
export async function initializeNewAccountSecurity(db: D1Database, userId: string) {
  await db
    .prepare("INSERT INTO account_security(user_id) VALUES(?) ON CONFLICT(user_id) DO NOTHING")
    .bind(userId)
    .run();
}
export async function ensureAccountSecurity(db: D1Database, userId: string) {
  await db
    .prepare(
      "INSERT INTO account_security(user_id,required,operator_blocked) VALUES(?,1,1) ON CONFLICT(user_id) DO NOTHING",
    )
    .bind(userId)
    .run();
  const row = await db
    .prepare("SELECT * FROM account_security WHERE user_id=?")
    .bind(userId)
    .first<Security>();
  if (!row) throw protectionConflict();
  return row;
}
export async function capturePrimaryEvidence(
  db: D1Database,
  userId: string,
  kind: PrimaryEvidence["kind"],
  generation: string,
): Promise<PrimaryEvidence> {
  const state = await ensureAccountSecurity(db, userId);
  if (state.credential_pending) throw protectionConflict();
  return { userId, epoch: state.epoch, kind, at: Date.now(), generation };
}
export async function recordCreatedSession(
  db: D1Database,
  session: { id: string; userId: string },
  generation: string,
  evidence?: PrimaryEvidence,
) {
  const state = await ensureAccountSecurity(db, session.userId);
  const valid =
    evidence?.userId === session.userId &&
    evidence.generation === generation &&
    evidence.epoch === state.epoch &&
    !state.credential_pending &&
    !state.operator_blocked;
  await db
    .prepare(
      "INSERT INTO account_session_protection(session_id,user_id,security_generation,epoch,primary_at,primary_kind) VALUES(?,?,?,?,?,?) ON CONFLICT(session_id) DO NOTHING",
    )
    .bind(
      session.id,
      session.userId,
      generation,
      evidence?.epoch ?? state.epoch,
      valid ? evidence.at : null,
      valid ? evidence.kind : null,
    )
    .run();
}
/** First credential INSERT cannot use the UPDATE trigger. Fail closed until exact after-write reconciliation. */
export async function beginCredentialCreation(
  db: D1Database,
  userId: string,
  passwordHash: string,
) {
  await ensureAccountSecurity(db, userId);
  const witness = await securityDigest(passwordHash);
  await db.batch([
    db
      .prepare(
        "UPDATE account_security SET epoch=epoch+1,changed_at=?,credential_pending=? WHERE user_id=? AND credential_pending IS NULL",
      )
      .bind(Date.now(), witness, userId),
    db.prepare("DELETE FROM oauth_consent WHERE user_id=?").bind(userId),
    db.prepare("DELETE FROM oauth_access_token WHERE user_id=?").bind(userId),
    db.prepare("DELETE FROM oauth_refresh_token WHERE user_id=?").bind(userId),
  ]);
  const state = await ensureAccountSecurity(db, userId);
  if (state.credential_pending !== witness) throw protectionConflict();
}
export async function finishCredentialCreation(
  db: D1Database,
  userId: string,
  passwordHash: string,
) {
  const witness = await securityDigest(passwordHash);
  const row = await db
    .prepare(
      "SELECT password FROM account WHERE user_id=? AND provider_id='credential' AND account_id=?",
    )
    .bind(userId, userId)
    .first<{ password: string }>();
  if (!row || (await securityDigest(row.password)) !== witness) throw protectionConflict();
  await db
    .prepare(
      "UPDATE account_security SET epoch=epoch+1,changed_at=?,credential_pending=NULL WHERE user_id=? AND credential_pending=?",
    )
    .bind(Date.now(), userId, witness)
    .run();
}
/** The session's account is suspended (ADR 0154); see `securityActor`'s `screen`. */
export class SuspendedSessionError extends Error {
  constructor() {
    super("account_suspended");
    this.name = "SuspendedSessionError";
  }
}
/**
 * `screen` folds the operator suspension check into this read, for a session that
 * loadSession read without it: a suspended account throws `SuspendedSessionError`
 * before anything else is checked or written.
 */
export async function securityActor(
  c: Ctx,
  options: { screen?: boolean; admission?: boolean } = {},
): Promise<SecurityActor> {
  const current = c.var.session;
  if (!current)
    throw new AccountProtectionError("account_protection_required", "Sign in to continue.");
  const userId = current.user.id,
    sessionId = current.session.id,
    db = c.var.accountSecurityDB,
    generation = securityGeneration(c.env);
  type Attempts = { attempts_at: number; attempts: number };
  type Fields<T, Prefix extends string> = {
    [K in keyof T as `${Prefix}_${K & string}`]: T[K];
  };
  type OptionalFields<T, Prefix extends string> = {
    [K in keyof T as `${Prefix}_${K & string}`]: T[K] | null;
  };
  type Joined = Fields<Security & Attempts, "s"> &
    OptionalFields<Factor, "f"> &
    OptionalFields<Protection & Attempts, "p"> & {
      e_id: string | null;
      e_generation: string | null;
      x_suspended?: number;
      x_admitted?: number;
    };
  const read = () =>
    db
      .prepare(
        `SELECT
          s.user_id AS s_user_id,
          s.epoch AS s_epoch,
          s.changed_at AS s_changed_at,
          s.required AS s_required,
          s.operator_blocked AS s_operator_blocked,
          s.factor_replacement_required AS s_factor_replacement_required,
          s.credential_pending AS s_credential_pending,
          s.passkey_reviewed_at AS s_passkey_reviewed_at,
          s.attempts_at AS s_attempts_at,
          s.attempts AS s_attempts,
          f.user_id AS f_user_id,
          f.security_generation AS f_security_generation,
          f.generation AS f_generation,
          f.secret AS f_secret,
          f.recovery_codes AS f_recovery_codes,
          f.last_step AS f_last_step,
          f.totp_unissued AS f_totp_unissued,
          f.pending_id AS f_pending_id,
          f.pending_session_id AS f_pending_session_id,
          f.pending_secret AS f_pending_secret,
          f.pending_recovery_codes AS f_pending_recovery_codes,
          f.pending_expires_at AS f_pending_expires_at,
          p.session_id AS p_session_id,
          p.user_id AS p_user_id,
          p.security_generation AS p_security_generation,
          p.epoch AS p_epoch,
          p.primary_at AS p_primary_at,
          p.primary_kind AS p_primary_kind,
          p.factor_at AS p_factor_at,
          p.factor_generation AS p_factor_generation,
          p.recovery_until AS p_recovery_until,
          p.attempts_at AS p_attempts_at,
          p.attempts AS p_attempts,
          e.id AS e_id,
          e.generation AS e_generation${
            options.screen ? `,\n          ${suspendedColumn} AS x_suspended` : ""
          }${options.admission ? `,\n          ${admissionSql("s.epoch")} AS x_admitted` : ""}
        FROM account_security s
        LEFT JOIN account_factor f ON f.user_id=s.user_id
        LEFT JOIN account_session_protection p ON p.session_id=? AND p.user_id=s.user_id
        LEFT JOIN account_security_environment e ON e.id='primary'
        WHERE s.user_id=?`,
      )
      .bind(
        ...(options.admission ? [sessionId, userId, generation, generation, generation] : []),
        sessionId,
        userId,
      )
      .first<Joined>();
  let row = await read();
  if (!row) {
    // The suspension check comes before the initializer writes anything.
    if (options.screen && (await accountSuspended(db, userId))) throw new SuspendedSessionError();
    // A restored/missing account is admitted only by the existing blocked
    // initializer. Read the complete state again after that asynchronous write.
    await ensureAccountSecurity(db, userId);
    row = await read();
    if (!row) throw protectionConflict();
  }
  if (options.screen && row.x_suspended) throw new SuspendedSessionError();
  const security: Security & Attempts = {
    user_id: row.s_user_id,
    epoch: row.s_epoch,
    changed_at: row.s_changed_at,
    required: row.s_required,
    operator_blocked: row.s_operator_blocked,
    factor_replacement_required: row.s_factor_replacement_required,
    credential_pending: row.s_credential_pending,
    passkey_reviewed_at: row.s_passkey_reviewed_at,
    attempts_at: row.s_attempts_at,
    attempts: row.s_attempts,
  };
  const factor: Factor | null =
    row.f_user_id === null
      ? null
      : {
          user_id: row.f_user_id!,
          security_generation: row.f_security_generation!,
          generation: row.f_generation!,
          secret: row.f_secret,
          recovery_codes: row.f_recovery_codes,
          last_step: row.f_last_step!,
          totp_unissued: row.f_totp_unissued!,
          pending_id: row.f_pending_id,
          pending_session_id: row.f_pending_session_id,
          pending_secret: row.f_pending_secret,
          pending_recovery_codes: row.f_pending_recovery_codes,
          pending_expires_at: row.f_pending_expires_at,
        };
  const protection: (Protection & Attempts) | null =
    row.p_session_id === null
      ? null
      : {
          session_id: row.p_session_id!,
          user_id: row.p_user_id!,
          security_generation: row.p_security_generation!,
          epoch: row.p_epoch!,
          primary_at: row.p_primary_at,
          primary_kind: row.p_primary_kind,
          factor_at: row.p_factor_at,
          factor_generation: row.p_factor_generation,
          recovery_until: row.p_recovery_until,
          attempts_at: row.p_attempts_at!,
          attempts: row.p_attempts!,
        };
  const environment = row.e_id === null ? null : { generation: row.e_generation! };
  if (
    c.env.APP_ENV !== "development" ||
    security.required ||
    security.factor_replacement_required !== 0 ||
    factor?.secret
  )
    await validateFactorKey(c.env, factor?.secret ?? factor?.pending_secret);
  return {
    userId,
    sessionId,
    security,
    factor,
    protection,
    generation,
    environmentCurrent: Boolean(generation && environment?.generation === generation),
    // MFA is optional everywhere (ADR 0171). Enrolling, an operator block or a pending
    // replacement makes the factor required for this account from then on.
    mandatory: Boolean(
      security.required ||
      security.operator_blocked ||
      security.factor_replacement_required !== 0 ||
      factor?.secret,
    ),
    emailVerified: current.user.emailVerified,
    ...(row.x_admitted === undefined ? {} : { admitted: row.x_admitted === 1 }),
  };
}
export function primaryReady(a: SecurityActor, now = Date.now()) {
  return Boolean(
    a.environmentCurrent &&
    !a.security.operator_blocked &&
    !a.security.credential_pending &&
    a.protection?.security_generation === a.generation &&
    a.protection.epoch === a.security.epoch &&
    a.protection.primary_at &&
    a.protection.primary_at <= now &&
    a.protection.primary_at + CEREMONY_MS > now,
  );
}
export function factorCurrent(a: SecurityActor) {
  return Boolean(a.factor?.secret && a.factor.security_generation === a.generation);
}
export function factorUsable(a: SecurityActor) {
  return a.security.factor_replacement_required === 0 && factorCurrent(a);
}
export function repairReady(a: SecurityActor, now = Date.now()) {
  return Boolean(
    a.security.factor_replacement_required === 1 &&
    factorCurrent(a) &&
    primaryReady(a, now) &&
    a.protection?.recovery_until &&
    a.protection.recovery_until > now,
  );
}
export function actorAssured(a: SecurityActor) {
  return Boolean(
    a.environmentCurrent &&
    !a.security.operator_blocked &&
    !a.security.credential_pending &&
    factorUsable(a) &&
    a.protection?.security_generation === a.generation &&
    a.protection.epoch === a.security.epoch &&
    a.protection.factor_at &&
    a.protection.factor_generation === a.factor?.generation &&
    !a.protection.recovery_until,
  );
}
export function recentUntil(a: SecurityActor, now = Date.now()) {
  const until = a.protection?.factor_at ? a.protection.factor_at + RECENT_FACTOR_MS : 0;
  return actorAssured(a) && until > now ? until : null;
}
export async function readAccountSecurity(c: Ctx): Promise<AccountSecurityStatus> {
  // All three reads key on the session's user, so they share one round trip.
  const userId = c.var.session?.user.id ?? "";
  const [a, methods, termsRequired] = await Promise.all([
    securityActor(c),
    // One statement: whether a password exists and how many keys the account holds.
    c.var.accountSecurityDB
      .prepare(
        "SELECT EXISTS(SELECT 1 FROM account WHERE user_id=?1 AND provider_id='credential' AND password IS NOT NULL) AS password,(SELECT count(*) FROM account_passkey WHERE user_id=?1) AS passkeys",
      )
      .bind(userId)
      .first<{ password: number; passkeys: number }>(),
    termsRequirement(c.env, c.var.accountSecurityDB, userId),
  ]);
  const now = Date.now();
  const operatorRecoveryRequired = Boolean(
    a.security.operator_blocked ||
    ![0, 1].includes(a.security.factor_replacement_required) ||
    (a.mandatory &&
      (!a.environmentCurrent ||
        Boolean(a.factor?.secret && !factorCurrent(a)) ||
        (a.security.factor_replacement_required === 1 && !factorCurrent(a)))),
  );
  const recovery = a.security.factor_replacement_required === 1;
  const state =
    operatorRecoveryRequired || recovery
      ? "recovery-required"
      : !a.mandatory
        ? "unenrolled"
        : actorAssured(a)
          ? "assured"
          : a.factor?.secret
            ? "challenge-required"
            : "setup-required";
  const recent = recentUntil(a, now);
  return {
    state,
    termsRequired,
    mandatory: a.mandatory,
    enrolled: Boolean(a.factor?.secret),
    // An account that enrolled with a passkey holds an authenticator key nobody was shown.
    authenticatorApp: Boolean(a.factor?.secret && !a.factor.totp_unissued),
    passkeys: methods?.passkeys ?? 0,
    // Credentials or sessions were revoked since the person last confirmed their keys.
    passkeyReview:
      (methods?.passkeys ?? 0) > 0 && a.security.changed_at > a.security.passkey_reviewed_at,
    emailVerified: a.emailVerified,
    primaryReady: primaryReady(a, now),
    passwordAvailable: Boolean(methods?.password),
    pendingEnrollment: Boolean(
      a.factor?.pending_id &&
      a.factor.pending_session_id === a.sessionId &&
      (a.factor.pending_expires_at ?? 0) > now,
    ),
    recentUntil: recent ? new Date(recent).toISOString() : null,
    operatorRecoveryRequired,
    repairReady: !operatorRecoveryRequired && repairReady(a, now),
  };
}
export function requireCurrentEnvironment(a: SecurityActor) {
  if (
    a.security.operator_blocked ||
    ![0, 1].includes(a.security.factor_replacement_required) ||
    !a.environmentCurrent ||
    (a.factor?.secret && !factorCurrent(a))
  )
    throw new AccountProtectionError(
      "account_protection_required",
      "Operator recovery is required before account protection can continue.",
    );
  if (a.security.credential_pending)
    throw new AccountProtectionError(
      "account_protection_required",
      "A credential change must be reconciled before continuing.",
    );
}
export async function requireAccountAssurance(c: Ctx) {
  return assureActor(await securityActor(c));
}
/** An account with mandatory protection needs an assured session. */
export function assureActor(a: SecurityActor) {
  if (!a.mandatory) return a;
  if (!actorAssured(a))
    throw new AccountProtectionError(
      "account_protection_required",
      "Complete account protection before opening private data.",
    );
  return a;
}
export function requirePrimary(a: SecurityActor) {
  requireCurrentEnvironment(a);
  if (!a.emailVerified)
    throw new AccountProtectionError(
      "primary_required",
      "Confirm your email address before setting up account protection.",
    );
  if (!primaryReady(a))
    throw new AccountProtectionError(
      "primary_required",
      "Confirm your password or sign in again with SSO before continuing.",
    );
}
/** Every effect is in the same transaction as current session/epoch/environment admission.
 * An `erasure` adds its identifier-only journal row to that transaction (ADR 0157). */
export async function securityBatch(
  c: Ctx,
  a: SecurityActor,
  statements: D1PreparedStatement[],
  condition = "1",
  params: unknown[] = [],
  erasure?: ErasureEntry,
) {
  const id = crypto.randomUUID();
  const scoped = c.var.securityWriteScope?.predicate();
  if (scoped) {
    condition = `(${condition}) AND (${scoped.sql})`;
    params.push(...scoped.params);
  }
  const reserves = c.var.securityWriteScope?.reserve(c.var.accountSecurityDB) ?? [];
  const guard = c.var.accountSecurityDB
    .prepare(
      `INSERT INTO batch_guard(id,verdict) SELECT ?,CASE WHEN EXISTS(SELECT 1 FROM session s JOIN account_security u ON u.user_id=s.user_id JOIN account_security_environment e ON e.id='primary' WHERE s.id=? AND s.user_id=? AND s.expires_at>${SECURITY_NOW_SQL} AND u.epoch=? AND u.credential_pending IS NULL AND u.operator_blocked=0 AND u.factor_replacement_required IN (0,1) AND e.generation=?) AND (${condition}) THEN 1 ELSE 0 END`,
    )
    .bind(id, a.sessionId, a.userId, a.security.epoch, a.generation, ...params);
  const journal = erasure ? [journalStatement(c.var.accountSecurityDB, erasure)] : [];
  try {
    const results = (
      await c.var.accountSecurityDB.batch([
        guard,
        ...reserves,
        ...statements,
        ...journal,
        c.var.accountSecurityDB.prepare("DELETE FROM batch_guard WHERE id=?").bind(id),
      ])
    ).slice(1 + reserves.length, -1 - journal.length);
    if (erasure)
      await flushAfterCommit(
        { DB: c.var.accountSecurityDB, ERASURE_JOURNAL: c.env.ERASURE_JOURNAL },
        [erasure],
      );
    return results;
  } catch (error) {
    if (error instanceof Error && /batch_guard_admitted/.test(error.message))
      throw protectionConflict();
    throw error;
  }
}
export async function budget(c: Ctx, a: SecurityActor) {
  requireCurrentEnvironment(a);
  await chargeVerificationAttempt(c, a);
}
export function primaryEligibility(a: SecurityActor) {
  return {
    sql: `EXISTS(SELECT 1 FROM account_session_protection WHERE session_id=? AND user_id=? AND epoch=? AND security_generation=? AND primary_at<=${SECURITY_NOW_SQL} AND primary_at>${SECURITY_NOW_SQL}-${CEREMONY_MS})`,
    params: [a.sessionId, a.userId, a.security.epoch, a.generation] as unknown[],
  };
}
/** Recovery grants authorize only this exact replacement ceremony. The account
 * marker survives primary login and is cleared only by verified confirmation. */
export function enrollmentEligibility(a: SecurityActor) {
  const primary = primaryEligibility(a);
  let sql = `(${primary.sql}) AND EXISTS(SELECT 1 FROM account_security WHERE user_id=? AND factor_replacement_required=?)`;
  const params: unknown[] = [...primary.params, a.userId, a.security.factor_replacement_required];
  if (a.security.factor_replacement_required === 1) {
    sql += ` AND EXISTS(SELECT 1 FROM account_session_protection p JOIN account_factor f ON f.user_id=p.user_id JOIN account_security u ON u.user_id=p.user_id AND u.epoch=p.epoch WHERE u.factor_replacement_required=1 AND p.session_id=? AND p.user_id=? AND p.epoch=? AND p.security_generation=? AND p.recovery_until>${SECURITY_NOW_SQL} AND f.generation=? AND f.secret IS NOT NULL AND f.security_generation=?)`;
    params.push(
      a.sessionId,
      a.userId,
      a.security.epoch,
      a.generation,
      a.factor!.generation,
      a.generation,
    );
  } else if (a.factor?.secret) {
    const factor = factorEligibility(a, true);
    sql += ` AND (${factor.sql})`;
    params.push(...factor.params);
  } else {
    sql += " AND NOT EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND secret IS NOT NULL)";
    params.push(a.userId);
  }
  return { sql, params };
}
export function factorEligibility(a: SecurityActor, recent: boolean) {
  return {
    sql: `EXISTS(SELECT 1 FROM account_session_protection p JOIN account_factor f ON f.user_id=p.user_id JOIN account_security u ON u.user_id=p.user_id AND u.epoch=p.epoch WHERE u.factor_replacement_required=0 AND p.session_id=? AND p.user_id=? AND p.epoch=? AND p.security_generation=? AND p.factor_at<=${SECURITY_NOW_SQL} AND p.factor_at IS NOT NULL${recent ? ` AND p.factor_at>${SECURITY_NOW_SQL}-${RECENT_FACTOR_MS}` : ""} AND p.factor_generation=? AND p.recovery_until IS NULL AND f.generation=p.factor_generation AND f.security_generation=p.security_generation AND f.secret IS NOT NULL)`,
    params: [a.sessionId, a.userId, a.security.epoch, a.generation, a.factor!.generation],
  };
}
export async function verifyPrimary(c: Ctx, password: string) {
  const a = await securityActor(c);
  requireCurrentEnvironment(a);
  await budget(c, a);
  const record = await c.var.accountSecurityDB
    .prepare(
      "SELECT password FROM account WHERE user_id=? AND provider_id='credential' AND account_id=?",
    )
    .bind(a.userId, a.userId)
    .first<{ password: string }>();
  const auth = await c.var.auth.$context;
  if (!record?.password || !(await auth.password.verify({ hash: record.password, password })))
    throw new AccountProtectionError("primary_required", "The password could not be verified.");
  await securityBatch(
    c,
    a,
    [
      c.var.accountSecurityDB
        .prepare(
          "UPDATE account_session_protection SET epoch=?,security_generation=?,primary_at=?,primary_kind='password',factor_at=CASE WHEN epoch=? AND security_generation=? THEN factor_at ELSE NULL END,factor_generation=CASE WHEN epoch=? AND security_generation=? THEN factor_generation ELSE NULL END,recovery_until=CASE WHEN epoch=? AND security_generation=? THEN recovery_until ELSE NULL END WHERE session_id=? AND user_id=?",
        )
        .bind(
          a.security.epoch,
          a.generation,
          Date.now(),
          a.security.epoch,
          a.generation,
          a.security.epoch,
          a.generation,
          a.security.epoch,
          a.generation,
          a.sessionId,
          a.userId,
        ),
    ],
    "EXISTS(SELECT 1 FROM account WHERE user_id=? AND provider_id='credential' AND password=?)",
    [a.userId, record.password],
  );
  return readAccountSecurity(c);
}
async function decrypt(c: Ctx, value: string) {
  try {
    return await symmetricDecrypt({ key: key(c), data: value });
  } catch {
    throw new AccountProtectionError(
      "account_protection_required",
      "Account protection is unavailable. Contact the operator.",
    );
  }
}
export async function encrypt(c: Ctx, value: string) {
  return symmetricEncrypt({ key: key(c), data: value });
}
export function freshCodes() {
  return Array.from({ length: 10 }, () => generateRandomString(24, "A-Z", "0-9"));
}
/** Offline codes are high-entropy, so a keyed digest bound to the account is
 * enough at rest. Earlier rows hold encrypted plaintext; reads accept both and
 * the next consumption or regeneration stores digests only. */
const RECOVERY_DIGESTS = "hmac-sha256:";
async function recoveryDigest(c: Ctx, userId: string, code: string) {
  const hmac = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(key(c)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    hmac,
    new TextEncoder().encode(`senlo-recovery-code:${userId}:${code}`),
  );
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export async function storedRecoveryCodes(c: Ctx, userId: string, codes: string[]) {
  const digests = await Promise.all(codes.map((code) => recoveryDigest(c, userId, code)));
  return RECOVERY_DIGESTS + JSON.stringify(digests);
}
async function recoveryDigests(c: Ctx, userId: string, stored: string) {
  if (stored.startsWith(RECOVERY_DIGESTS)) {
    const digests: unknown = JSON.parse(stored.slice(RECOVERY_DIGESTS.length));
    if (
      !Array.isArray(digests) ||
      !digests.every((v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v))
    )
      throw new Error("security_recovery_storage_invalid");
    return digests as string[];
  }
  const codes: unknown = JSON.parse(await decrypt(c, stored));
  if (!Array.isArray(codes) || !codes.every((v) => typeof v === "string"))
    throw new Error("security_recovery_storage_invalid");
  return Promise.all(codes.map((code: string) => recoveryDigest(c, userId, code)));
}
export async function startEnrollment(c: Ctx) {
  const a = await securityActor(c);
  requirePrimary(a);
  const repair = repairReady(a);
  if (a.security.factor_replacement_required === 1 && !repair)
    throw new AccountProtectionError(
      "account_protection_required",
      "Use an unused offline recovery code before replacing the authenticator.",
    );
  if (a.factor?.secret && !repair)
    c.var.setSecurityWriteScope(await createSecurityScope(c, a, true));
  const eligibility = enrollmentEligibility(a);
  await admitSecurityOperation(c, a, "enrollment", eligibility);
  const secret = generateRandomString(32),
    codes = freshCodes(),
    id = crypto.randomUUID(),
    expires = Date.now() + CEREMONY_MS;
  const encrypted = await encrypt(c, secret),
    recovery = await storedRecoveryCodes(c, a.userId, codes);
  await securityBatch(
    c,
    a,
    [
      c.var.accountSecurityDB
        .prepare(
          "INSERT INTO account_factor(user_id,security_generation,pending_id,pending_session_id,pending_secret,pending_recovery_codes,pending_expires_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET pending_id=excluded.pending_id,pending_session_id=excluded.pending_session_id,pending_secret=excluded.pending_secret,pending_recovery_codes=excluded.pending_recovery_codes,pending_expires_at=excluded.pending_expires_at",
        )
        .bind(a.userId, a.generation, id, a.sessionId, encrypted, recovery, expires),
    ],
    eligibility.sql,
    eligibility.params,
  );
  const totpUri = createOTP(secret, { digits: 6, period: 30 }).url(
    c.env.PRODUCT_DISPLAY_NAME,
    c.var.session!.user.email,
  );
  return {
    enrollmentId: id,
    totpUri,
    manualKey: new URL(totpUri).searchParams.get("secret")!,
    recoveryCodes: codes,
  };
}
async function acceptedStep(c: Ctx, encrypted: string, code: string) {
  const secret = await decrypt(c, encrypted),
    counter = Math.floor(Date.now() / 30_000),
    otp = createOTP(secret, { digits: 6, period: 30 });
  let match = -1;
  for (let step = counter - 1; step <= counter + 1; step++)
    if (constantTimeEqual(await otp.hotp(step), code)) match = step;
  if (match < 0)
    throw new AccountProtectionError(
      "security_conflict",
      "The authenticator code could not be verified.",
      409,
    );
  return match;
}
export async function candidateSession(c: Ctx, a: SecurityActor) {
  const previous = c.var.session!.session,
    id = crypto.randomUUID(),
    token = generateRandomString(32),
    now = Date.now();
  await c.var.accountSecurityDB
    .prepare(
      "INSERT INTO session(id,token,user_id,created_at,updated_at,expires_at,active_organization_id) VALUES(?,?,?,?,?,?,?)",
    )
    .bind(
      id,
      token,
      a.userId,
      now,
      now,
      now + 7 * 24 * 60 * 60_000,
      previous.activeOrganizationId ?? null,
    )
    .run();
  return { id, token };
}
export async function adoptSession(c: Ctx, id: string, token: string) {
  const result = await c.var.auth.api.securitySessionCookie({
    body: { token },
    returnHeaders: true,
  });
  for (const cookie of result.headers.getSetCookie())
    c.header("Set-Cookie", cookie, { append: true });
  c.set("securitySessionRotated", true);
  const refreshed = await c.var.auth.api.getSession({
    headers: new Headers({
      cookie: result.headers
        .getSetCookie()
        .map((v) => v.split(";")[0])
        .join("; "),
    }),
    query: { disableCookieCache: true },
  });
  if (!refreshed || refreshed.session.id !== id) throw protectionConflict();
  c.set("session", refreshed);
}
export async function confirmEnrollment(c: Ctx, enrollmentId: string, code: string) {
  const a = await securityActor(c);
  requirePrimary(a);
  if (a.security.factor_replacement_required === 1 && !repairReady(a))
    throw new AccountProtectionError(
      "account_protection_required",
      "Use an unused offline recovery code before replacing the authenticator.",
    );
  await budget(c, a);
  const f = a.factor;
  if (
    !f?.pending_secret ||
    !f.pending_recovery_codes ||
    f.pending_id !== enrollmentId ||
    f.pending_session_id !== a.sessionId ||
    (f.pending_expires_at ?? 0) <= Date.now()
  )
    throw protectionConflict();
  const step = await acceptedStep(c, f.pending_secret, code),
    next = await candidateSession(c, a),
    now = Date.now();
  try {
    await securityBatch(
      c,
      a,
      [
        c.var.accountSecurityDB
          .prepare(
            // Optional setup (ADR 0171): an abandoned start leaves the account unenrolled;
            // a verified factor is required from now on.
            `UPDATE account_security SET epoch=epoch+1,changed_at=?,factor_replacement_required=0,required=1,${OWN_SECURITY_CHANGE} WHERE user_id=?`,
          )
          .bind(now, now, a.userId),
        c.var.accountSecurityDB
          .prepare(
            "UPDATE account_factor SET security_generation=?,generation=generation+1,secret=pending_secret,recovery_codes=pending_recovery_codes,last_step=?,totp_unissued=0,pending_id=NULL,pending_session_id=NULL,pending_secret=NULL,pending_recovery_codes=NULL,pending_expires_at=NULL WHERE user_id=?",
          )
          .bind(a.generation, step, a.userId),
        c.var.accountSecurityDB
          .prepare(
            "INSERT INTO account_session_protection(session_id,user_id,security_generation,epoch,primary_at,primary_kind,factor_at,factor_generation,attempts_at,attempts,enrollment_start_tat,proof_mint_tat) SELECT ?,?,?,s.epoch,p.primary_at,p.primary_kind,?,f.generation,p.attempts_at,p.attempts,p.enrollment_start_tat,p.proof_mint_tat FROM account_security s JOIN account_factor f ON f.user_id=s.user_id JOIN account_session_protection p ON p.user_id=s.user_id AND p.session_id=? WHERE s.user_id=?",
          )
          .bind(next.id, a.userId, a.generation, now, a.sessionId, a.userId),
        c.var.accountSecurityDB.prepare("DELETE FROM oauth_consent WHERE user_id=?").bind(a.userId),
        c.var.accountSecurityDB
          .prepare("DELETE FROM oauth_access_token WHERE user_id=?")
          .bind(a.userId),
        c.var.accountSecurityDB
          .prepare("DELETE FROM oauth_refresh_token WHERE user_id=?")
          .bind(a.userId),
        c.var.accountSecurityDB
          .prepare("DELETE FROM session WHERE user_id=? AND id<>?")
          .bind(a.userId, next.id),
      ],
      `EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND pending_id=? AND pending_session_id=? AND pending_secret=? AND pending_expires_at>${SECURITY_NOW_SQL} AND generation=?) AND (${enrollmentEligibility(a).sql}) AND ? BETWEEN CAST(${SECURITY_NOW_SQL}/30000 AS INTEGER)-1 AND CAST(${SECURITY_NOW_SQL}/30000 AS INTEGER)+1`,
      [
        a.userId,
        enrollmentId,
        a.sessionId,
        f.pending_secret,
        f.generation,
        ...enrollmentEligibility(a).params,
        step,
      ],
      erasureEntry("factor_changed", { userId: a.userId }, now),
    );
    await c.var.accountSecurityNotice("factor_enrolled", a.userId, a.security.epoch + 1);
    await adoptSession(c, next.id, next.token);
    c.var.event.set({
      securityAction: "factor_enrolled",
      securityOutcome: "confirmed",
    });
    return readAccountSecurity(c);
  } catch (error) {
    await c.var.accountSecurityDB
      .prepare(
        "DELETE FROM session WHERE id=? AND NOT EXISTS(SELECT 1 FROM account_session_protection WHERE session_id=?)",
      )
      .bind(next.id, next.id)
      .run();
    throw error;
  }
}
/** One way to prove the account's factor inside the guarded batch: its writes and
 * the condition they need. An authenticator code and a passkey or security key
 * assertion (ADR 0234) both end in the same session promotion. */
export interface FactorMethod {
  statements: D1PreparedStatement[];
  condition: string;
  params: unknown[];
  /** The proof also verified the person, so it refreshes primary authentication. */
  primary?: boolean;
}
export type FactorProof = string | ((a: SecurityActor) => Promise<FactorMethod>);
async function codeMethod(c: Ctx, a: SecurityActor, code: string): Promise<FactorMethod> {
  const f = a.factor!;
  // Nobody holds a key that was never shown, so no code can be the person's.
  if (f.totp_unissued)
    throw new AccountProtectionError(
      "security_conflict",
      "This account has no authenticator app. Use a passkey, security key or recovery code.",
      409,
    );
  const step = await acceptedStep(c, f.secret!, code);
  return {
    statements: [
      c.var.accountSecurityDB
        .prepare("UPDATE account_factor SET last_step=? WHERE user_id=?")
        .bind(step, a.userId),
    ],
    condition: `EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND secret=? AND last_step<?) AND ? BETWEEN CAST(${SECURITY_NOW_SQL}/30000 AS INTEGER)-1 AND CAST(${SECURITY_NOW_SQL}/30000 AS INTEGER)+1`,
    params: [a.userId, f.secret, step, step],
  };
}
/** The writes and condition that consume one factor proof. */
export function factorMethod(c: Ctx, a: SecurityActor, proof: FactorProof) {
  return typeof proof === "string" ? codeMethod(c, a, proof) : proof(a);
}
export async function verifyFactor(c: Ctx, proof: FactorProof) {
  const a = await securityActor(c),
    alreadyAssured = actorAssured(a);
  if (alreadyAssured) requireCurrentEnvironment(a);
  else requirePrimary(a);
  await budget(c, a);
  const f = a.factor;
  if (!f?.secret || !factorUsable(a)) throw protectionConflict();
  const method = await factorMethod(c, a, proof),
    now = Date.now();
  const next = alreadyAssured ? null : await candidateSession(c, a);
  const statements = [...method.statements];
  if (next) {
    statements.push(
      c.var.accountSecurityDB
        .prepare(
          "INSERT INTO account_session_protection(session_id,user_id,security_generation,epoch,primary_at,primary_kind,factor_at,factor_generation,attempts_at,attempts,enrollment_start_tat,proof_mint_tat) SELECT ?,user_id,security_generation,epoch,primary_at,primary_kind,?,?,attempts_at,attempts,enrollment_start_tat,proof_mint_tat FROM account_session_protection WHERE session_id=? AND user_id=?",
        )
        .bind(next.id, now, f.generation, a.sessionId, a.userId),
      c.var.accountSecurityDB
        .prepare("DELETE FROM session WHERE id=? AND user_id=?")
        .bind(a.sessionId, a.userId),
    );
  } else
    statements.push(
      c.var.accountSecurityDB
        .prepare(
          `UPDATE account_session_protection SET factor_at=?,factor_generation=?,recovery_until=NULL${method.primary ? ",primary_at=?,primary_kind='passkey'" : ""} WHERE session_id=? AND user_id=?`,
        )
        .bind(now, f.generation, ...(method.primary ? [now] : []), a.sessionId, a.userId),
    );
  try {
    await securityBatch(
      c,
      a,
      statements,
      `EXISTS(SELECT 1 FROM account_security WHERE user_id=? AND factor_replacement_required=0) AND EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND security_generation=? AND generation=? AND secret IS NOT NULL) AND (${method.condition}) AND (${alreadyAssured ? factorEligibility(a, false).sql : primaryEligibility(a).sql})`,
      [
        a.userId,
        a.userId,
        a.generation,
        f.generation,
        ...method.params,
        ...(alreadyAssured ? factorEligibility(a, false).params : primaryEligibility(a).params),
      ],
    );
    if (next) await adoptSession(c, next.id, next.token);
  } catch (error) {
    if (next)
      await c.var.accountSecurityDB
        .prepare(
          "DELETE FROM session WHERE id=? AND NOT EXISTS(SELECT 1 FROM account_session_protection WHERE session_id=?)",
        )
        .bind(next.id, next.id)
        .run();
    throw error;
  }
  c.var.event.set({
    securityAction: "factor_verified",
    securityOutcome: "confirmed",
  });
  return readAccountSecurity(c);
}
export async function recoverFactor(c: Ctx, code: string) {
  const a = await securityActor(c);
  requirePrimary(a);
  await budget(c, a);
  const f = a.factor;
  if (!f?.recovery_codes || !factorCurrent(a)) throw protectionConflict();
  const digests = await recoveryDigests(c, a.userId, f.recovery_codes),
    candidate = await recoveryDigest(c, a.userId, code.trim());
  let index = -1;
  // Compare every digest so timing does not reveal the matching position.
  digests.forEach((digest, at) => {
    if (constantTimeEqual(digest, candidate) && index < 0) index = at;
  });
  if (index < 0) throw protectionConflict();
  digests.splice(index, 1);
  const encrypted = RECOVERY_DIGESTS + JSON.stringify(digests),
    now = Date.now();
  await securityBatch(
    c,
    a,
    [
      c.var.accountSecurityDB
        .prepare(
          "UPDATE account_security SET epoch=epoch+1,changed_at=?,factor_replacement_required=1 WHERE user_id=?",
        )
        .bind(now, a.userId),
      c.var.accountSecurityDB
        .prepare(
          "UPDATE account_factor SET recovery_codes=?,pending_id=NULL,pending_session_id=NULL,pending_secret=NULL,pending_recovery_codes=NULL,pending_expires_at=NULL WHERE user_id=?",
        )
        .bind(encrypted, a.userId),
      c.var.accountSecurityDB
        .prepare(
          "UPDATE account_session_protection SET epoch=epoch+1,factor_at=NULL,factor_generation=NULL,recovery_until=? WHERE session_id=? AND user_id=?",
        )
        .bind(now + CEREMONY_MS, a.sessionId, a.userId),
      // An offline code replaces every factor: lost or stolen passkeys and security
      // keys stop working too, and are added again after replacement (ADR 0234).
      c.var.accountSecurityDB.prepare("DELETE FROM account_passkey WHERE user_id=?").bind(a.userId),
      c.var.accountSecurityDB.prepare("DELETE FROM oauth_consent WHERE user_id=?").bind(a.userId),
      c.var.accountSecurityDB
        .prepare("DELETE FROM oauth_access_token WHERE user_id=?")
        .bind(a.userId),
      c.var.accountSecurityDB
        .prepare("DELETE FROM oauth_refresh_token WHERE user_id=?")
        .bind(a.userId),
      c.var.accountSecurityDB
        .prepare("DELETE FROM session WHERE user_id=? AND id<>?")
        .bind(a.userId, a.sessionId),
    ],
    `EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND security_generation=? AND generation=? AND recovery_codes=?) AND (${primaryEligibility(a).sql})`,
    [a.userId, a.generation, f.generation, f.recovery_codes, ...primaryEligibility(a).params],
    erasureEntry("recovery_used", { userId: a.userId }, now),
  );
  await c.var.accountSecurityNotice("factor_recovery", a.userId, a.security.epoch + 1);
  c.var.event.set({
    securityAction: "factor_recovery",
    securityOutcome: "restricted",
  });
  return readAccountSecurity(c);
}
export async function authorizeAction(
  c: Ctx,
  input: { proof?: FactorProof; method: string; path: string; bodySha256: string },
) {
  const before = await securityActor(c);
  if (input.proof) {
    if (actorAssured(before)) requireCurrentEnvironment(before);
    else requirePrimary(before);
    if (!factorUsable(before)) throw protectionConflict();
  } else if (!actorAssured(before) || !recentUntil(before))
    throw new AccountProtectionError(
      "mfa_step_up_required",
      "Confirm with your authenticator, passkey or security key to approve this action.",
    );
  const eligibility =
    input.proof && !actorAssured(before)
      ? {
          sql: `(${primaryEligibility(before).sql}) AND EXISTS(SELECT 1 FROM account_security WHERE user_id=? AND factor_replacement_required=0) AND EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND security_generation=? AND generation=? AND secret IS NOT NULL)`,
          params: [
            ...primaryEligibility(before).params,
            before.userId,
            before.userId,
            before.generation,
            before.factor!.generation,
          ],
        }
      : factorEligibility(before, !input.proof);
  await admitSecurityOperation(c, before, "proof", eligibility);
  // The existing verifier owns exactly one separate verification-attempt charge.
  if (input.proof) await verifyFactor(c, input.proof);
  const a = await requireAccountAssurance(c),
    until = recentUntil(a);
  if (!until)
    throw new AccountProtectionError(
      "mfa_step_up_required",
      "Confirm with your authenticator, passkey or security key to approve this action.",
    );
  const id = crypto.randomUUID(),
    expires = Math.min(until, Date.now() + RECENT_FACTOR_MS);
  await securityBatch(
    c,
    a,
    [
      c.var.accountSecurityDB
        .prepare(
          "INSERT INTO account_action_proof(id,session_id,user_id,security_generation,epoch,factor_generation,method,path,body_sha256,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(
          id,
          a.sessionId,
          a.userId,
          a.generation,
          a.security.epoch,
          a.factor!.generation,
          input.method,
          input.path,
          input.bodySha256,
          expires,
        ),
    ],
    `(${factorEligibility(a, true).sql}) AND ?>${SECURITY_NOW_SQL}`,
    [...factorEligibility(a, true).params, expires],
  );
  return { proofId: id, expiresAt: new Date(expires).toISOString() };
}
export async function regenerateRecovery(c: Ctx) {
  const a = await requireAccountAssurance(c);
  requirePrimary(a);
  if (!recentUntil(a))
    throw new AccountProtectionError("mfa_step_up_required", "Verify your authenticator first.");
  const codes = freshCodes(),
    encrypted = await storedRecoveryCodes(c, a.userId, codes),
    now = Date.now();
  await securityBatch(
    c,
    a,
    [
      c.var.accountSecurityDB
        .prepare(
          `UPDATE account_security SET epoch=epoch+1,changed_at=?,${OWN_SECURITY_CHANGE} WHERE user_id=?`,
        )
        .bind(now, now, a.userId),
      c.var.accountSecurityDB
        .prepare("UPDATE account_factor SET recovery_codes=? WHERE user_id=?")
        .bind(encrypted, a.userId),
      c.var.accountSecurityDB
        .prepare(
          "UPDATE account_session_protection SET epoch=epoch+1 WHERE session_id=? AND user_id=?",
        )
        .bind(a.sessionId, a.userId),
      c.var.accountSecurityDB.prepare("DELETE FROM oauth_consent WHERE user_id=?").bind(a.userId),
      c.var.accountSecurityDB
        .prepare("DELETE FROM oauth_access_token WHERE user_id=?")
        .bind(a.userId),
      c.var.accountSecurityDB
        .prepare("DELETE FROM oauth_refresh_token WHERE user_id=?")
        .bind(a.userId),
      c.var.accountSecurityDB
        .prepare("DELETE FROM session WHERE user_id=? AND id<>?")
        .bind(a.userId, a.sessionId),
    ],
    `EXISTS(SELECT 1 FROM account_factor WHERE user_id=? AND generation=? AND recovery_codes=?) AND (${primaryEligibility(a).sql}) AND (${factorEligibility(a, true).sql})`,
    [
      a.userId,
      a.factor!.generation,
      a.factor!.recovery_codes,
      ...primaryEligibility(a).params,
      ...factorEligibility(a, true).params,
    ],
    erasureEntry("recovery_codes_changed", { userId: a.userId }, now),
  );
  await c.var.accountSecurityNotice("recovery_codes_regenerated", a.userId, a.security.epoch + 1);
  c.var.event.set({
    securityAction: "recovery_codes_regenerated",
    securityOutcome: "confirmed",
  });
  return { recoveryCodes: codes, status: await readAccountSecurity(c) };
}

/** Protected credential changes commit the credential barrier and revocation together.
 * Stock local-unprotected requests retain Better Auth's existing implementation. */
export async function changeProtectedPassword(
  c: Ctx,
  input: { currentPassword: string; newPassword: string },
) {
  const a = await requireAccountAssurance(c);
  requireCurrentEnvironment(a);
  await budget(c, a);
  const auth = await c.var.auth.$context;
  if (
    input.newPassword.length < auth.password.config.minPasswordLength ||
    input.newPassword.length > auth.password.config.maxPasswordLength ||
    input.currentPassword.length > auth.password.config.maxPasswordLength
  )
    throw new AccountProtectionError(
      "primary_required",
      "Use a password within this installation's accepted length.",
    );
  const previous = await c.var.accountSecurityDB
    .prepare(
      "SELECT id,password FROM account WHERE user_id=? AND provider_id='credential' AND account_id=?",
    )
    .bind(a.userId, a.userId)
    .first<{ id: string; password: string }>();
  if (
    !previous?.password ||
    !(await auth.password.verify({
      hash: previous.password,
      password: input.currentPassword,
    }))
  )
    throw new AccountProtectionError("primary_required", "The password could not be verified.");
  const hash = await auth.password.hash(input.newPassword);
  await securityBatch(
    c,
    a,
    [
      c.var.accountSecurityDB
        .prepare(
          "UPDATE account SET password=? WHERE id=? AND user_id=? AND provider_id='credential' AND password=?",
        )
        .bind(hash, previous.id, a.userId, previous.password),
      c.var.accountSecurityDB.prepare("DELETE FROM session WHERE user_id=?").bind(a.userId),
    ],
    "EXISTS(SELECT 1 FROM account WHERE id=? AND user_id=? AND password=?)",
    [previous.id, a.userId, previous.password],
    erasureEntry("password_changed", { userId: a.userId }),
  );
  c.set("securitySessionRotated", true);
  await c.var.accountSecurityNotice("password_changed", a.userId, a.security.epoch + 1);
  c.var.event.set({
    securityAction: "password_changed",
    securityOutcome: "sessions_revoked",
  });
  const user = c.var.session!.user;
  return {
    token: null,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      image: user.image,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    },
  };
}
