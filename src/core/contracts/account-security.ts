import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

/** Passkeys and security keys one account may hold (ADR 0234). */
export const PASSKEY_LIMIT = 10;
export const accountProtectionState = z.enum([
  "setup-required",
  "challenge-required",
  "recovery-required",
  "assured",
  "unenrolled",
]);
export const accountSecurityStatus = z.object({
  state: accountProtectionState,
  mandatory: z.boolean(),
  operatorRecoveryRequired: z.boolean(),
  enrolled: z.boolean(),
  emailVerified: z.boolean(),
  primaryReady: z.boolean(),
  repairReady: z.boolean(),
  passwordAvailable: z.boolean(),
  pendingEnrollment: z.boolean(),
  recentUntil: z.iso.datetime().nullable(),
  /** The published terms version this account still has to accept (ADR 0153). */
  termsRequired: z.string().max(32).nullish(),
  /** An authenticator app is set up. False for an account that enrolled with a
   * passkey or security key only (ADR 0234). Absent from older servers. */
  authenticatorApp: z.boolean().optional(),
  /** How many passkeys and security keys the account has. */
  passkeys: z.number().int().min(0).max(PASSKEY_LIMIT).optional(),
  /** The password or sessions were revoked since the person last confirmed that
   * every key is theirs; keys survive those changes, so the app asks once. */
  passkeyReview: z.boolean().optional(),
});
export type AccountSecurityStatus = z.output<typeof accountSecurityStatus>;
export type AccountProtectionState = z.output<typeof accountProtectionState>;

const code = z.string().regex(/^\d{6}$/, "Enter the six-digit authenticator code.");
const recoveryCode = z.string().trim().min(8).max(96);
const recoveryCodes = z.array(z.string().min(16).max(96)).min(8).max(20);
const empty = z.object({});
const root = "/api/account-security";
const jsonBound = 8192;

export const getAccountSecurity = defineEndpoint({
  method: "GET",
  path: root,
  response: accountSecurityStatus,
});
/** Accepts exactly the version the person reviewed; a newer version answers 409. */
export const acceptTerms = defineEndpoint({
  method: "POST",
  path: `${root}/terms`,
  body: z.object({ version: z.string().min(1).max(32) }),
  response: accountSecurityStatus,
  maxRequestBytes: jsonBound,
});
export const verifyAccountPrimary = defineEndpoint({
  method: "POST",
  path: `${root}/primary`,
  body: z.object({ password: z.string().min(1).max(128) }),
  response: accountSecurityStatus,
  maxRequestBytes: jsonBound,
});
export const startAccountEnrollment = defineEndpoint({
  method: "POST",
  path: `${root}/enrollment`,
  body: empty,
  response: z.object({
    enrollmentId: z.uuid(),
    totpUri: z.string().max(2048).startsWith("otpauth://totp/"),
    manualKey: z.string().regex(/^[A-Z2-7]{16,128}$/),
    recoveryCodes,
  }),
  maxRequestBytes: jsonBound,
});
export const confirmAccountEnrollment = defineEndpoint({
  method: "POST",
  path: `${root}/enrollment/verify`,
  body: z.object({ enrollmentId: z.uuid(), code, recoverySaved: z.literal(true) }),
  response: accountSecurityStatus,
  maxRequestBytes: jsonBound,
});
// WebAuthn values travel as base64url, as `PublicKeyCredential.toJSON()` encodes them.
const base64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);
const transports = z.array(z.string().min(1).max(16)).max(8);
const credentialDescriptor = z.object({
  type: z.literal("public-key"),
  id: base64url(1400),
  transports: transports.optional(),
});
export const passkeyCreationOptions = z.object({
  rp: z.object({ id: z.string().min(1).max(253), name: z.string().min(1).max(100) }),
  user: z.object({
    id: base64url(88),
    name: z.string().min(1).max(320),
    displayName: z.string().min(1).max(320),
  }),
  challenge: base64url(64),
  pubKeyCredParams: z
    .array(z.object({ type: z.literal("public-key"), alg: z.number().int() }))
    .min(1)
    .max(4),
  timeout: z.number().int().positive(),
  attestation: z.literal("none"),
  authenticatorSelection: z.object({
    residentKey: z.literal("preferred"),
    userVerification: z.literal("preferred"),
  }),
  excludeCredentials: z.array(credentialDescriptor).max(PASSKEY_LIMIT),
});
export type PasskeyCreationOptions = z.output<typeof passkeyCreationOptions>;
export const passkeyRequestOptions = z.object({
  challenge: base64url(64),
  rpId: z.string().min(1).max(253),
  timeout: z.number().int().positive(),
  userVerification: z.enum(["required", "preferred"]),
  allowCredentials: z.array(credentialDescriptor).max(PASSKEY_LIMIT),
});
export type PasskeyRequestOptions = z.output<typeof passkeyRequestOptions>;
/** What the browser returns from `navigator.credentials.create()`. */
export const passkeyAttestation = z.object({
  clientDataJSON: base64url(4096),
  attestationObject: base64url(16384),
  transports: transports.optional(),
});
export type PasskeyAttestation = z.output<typeof passkeyAttestation>;
/** What the browser returns from `navigator.credentials.get()`. */
export const passkeyAssertion = z.object({
  id: base64url(1400),
  clientDataJSON: base64url(4096),
  authenticatorData: base64url(2048),
  signature: base64url(2048),
  userHandle: base64url(128).nullish(),
});
export type PasskeyAssertion = z.output<typeof passkeyAssertion>;
const passkeyProof = z.object({ challengeId: z.uuid(), credential: passkeyAssertion });
export const passkeyName = z.string().trim().min(1).max(60);
export const passkeySchema = z.object({
  id: z.uuid(),
  name: z.string().min(1).max(60),
  createdAt: z.iso.datetime(),
  lastUsedAt: z.iso.datetime().nullable(),
  /** Synced by its provider (a passkey) rather than bound to one device or key. */
  synced: z.boolean(),
  /** Verifies its user, so it can sign in without a password. */
  signsIn: z.boolean(),
});
export type AccountPasskey = z.output<typeof passkeySchema>;
const passkeyBound = 32_768;

export const verifyAccountFactor = defineEndpoint({
  method: "POST",
  path: `${root}/verify`,
  body: z.union([z.object({ code }), z.object({ passkey: passkeyProof })]),
  response: accountSecurityStatus,
  maxRequestBytes: passkeyBound,
});
export const recoverAccountFactor = defineEndpoint({
  method: "POST",
  path: `${root}/recover`,
  body: z.object({ code: recoveryCode }),
  response: accountSecurityStatus,
  maxRequestBytes: jsonBound,
});
const protectedAction = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z
    .string()
    .min(6)
    .max(4096)
    .refine(
      (value) =>
        value.startsWith("/api/") &&
        [...value].every((char) => char.charCodeAt(0) > 32 && char !== "#"),
      "Use an API path without spaces, control characters or fragments.",
    ),
  bodySha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const accountActionInput = protectedAction
  .extend({
    // Both omitted only when the server has a recent, current factor ceremony.
    code: code.optional(),
    passkey: passkeyProof.optional(),
  })
  .refine((value) => !(value.code && value.passkey), "Send one proof.");
export const authorizeAccountAction = defineEndpoint({
  method: "POST",
  path: `${root}/step-up`,
  body: accountActionInput,
  response: z.object({ proofId: z.uuid(), expiresAt: z.iso.datetime() }),
  maxRequestBytes: passkeyBound,
});

export const listAccountPasskeys = defineEndpoint({
  method: "GET",
  path: `${root}/passkeys`,
  response: z.object({ passkeys: z.array(passkeySchema).max(PASSKEY_LIMIT) }),
});
/** Adding a key always carries a fresh proof made for this request, never a
 * recent sign-in or approval: the password for an account without a factor
 * (which also starts enrollment and returns its recovery codes), otherwise a new
 * authenticator code or an existing key's assertion for the purpose `add-key`. */
export const startPasskeyRegistration = defineEndpoint({
  method: "POST",
  path: `${root}/passkeys/registration`,
  body: z
    .object({
      password: z.string().min(1).max(128).optional(),
      code: code.optional(),
      passkey: passkeyProof.optional(),
    })
    .refine(
      (value) => [value.password, value.code, value.passkey].filter(Boolean).length === 1,
      "Send one proof.",
    ),
  response: z.object({
    challengeId: z.uuid(),
    options: passkeyCreationOptions,
    recoveryCodes: recoveryCodes.optional(),
  }),
  maxRequestBytes: passkeyBound,
});
export const finishPasskeyRegistration = defineEndpoint({
  method: "POST",
  path: `${root}/passkeys`,
  body: z.object({
    challengeId: z.uuid(),
    name: passkeyName,
    credential: passkeyAttestation,
    /** Required when this registration enrolls the account. */
    recoverySaved: z.literal(true).optional(),
  }),
  response: z.object({ passkey: passkeySchema, status: accountSecurityStatus }),
  maxRequestBytes: passkeyBound,
});
export const renameAccountPasskey = defineEndpoint({
  method: "PATCH",
  path: `${root}/passkeys/:id`,
  params: z.object({ id: z.uuid() }),
  body: z.object({ name: passkeyName }),
  response: z.object({ passkey: passkeySchema }),
  maxRequestBytes: jsonBound,
});
export const removeAccountPasskey = defineEndpoint({
  method: "DELETE",
  path: `${root}/passkeys/:id`,
  params: z.object({ id: z.uuid() }),
  response: z.object({ removed: z.literal(true), status: accountSecurityStatus }),
});
/** A challenge for the signed-in account's own keys: the sign-in second step, or
 * approval of the named action. */
export const startPasskeyAssertion = defineEndpoint({
  method: "POST",
  path: `${root}/passkeys/assertion`,
  body: z
    .object({ action: protectedAction.optional(), purpose: z.literal("add-key").optional() })
    .refine((value) => !(value.action && value.purpose), "Name one purpose."),
  response: z.object({ challengeId: z.uuid(), options: passkeyRequestOptions }),
  maxRequestBytes: jsonBound,
});
/** "These are all mine": only a session that proved the current password. */
export const confirmPasskeyReview = defineEndpoint({
  method: "POST",
  path: `${root}/passkeys/reviewed`,
  body: empty,
  response: accountSecurityStatus,
  maxRequestBytes: jsonBound,
});
/** Signed out: any passkey this browser offers. Names no account. */
export const startPasskeySignIn = defineEndpoint({
  method: "POST",
  path: `${root}/passkeys/sign-in/options`,
  body: empty,
  response: z.object({ challengeId: z.uuid(), options: passkeyRequestOptions }),
  maxRequestBytes: jsonBound,
});
export const finishPasskeySignIn = defineEndpoint({
  method: "POST",
  path: `${root}/passkeys/sign-in`,
  body: passkeyProof,
  response: z.object({ signedIn: z.literal(true) }),
  maxRequestBytes: passkeyBound,
});
// Action proof travels in X-Senlo-Action-Proof, avoiding a circular body hash.
export const revokeAccountSessions = defineEndpoint({
  method: "POST",
  path: `${root}/revoke-all`,
  body: empty,
  response: z.object({ revoked: z.literal(true) }),
  maxRequestBytes: jsonBound,
});
export const accountSessionSchema = z.object({
  id: z.string().min(1).max(128),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  current: z.boolean(),
});
export const listAccountSessions = defineEndpoint({
  method: "GET",
  path: `${root}/sessions`,
  response: z.object({ sessions: z.array(accountSessionSchema).max(100) }),
});
export const revokeAccountSession = defineEndpoint({
  method: "DELETE",
  path: `${root}/sessions/:id`,
  params: z.object({ id: z.string().min(1).max(128) }),
  response: z.object({ revoked: z.literal(true) }),
});
export const regenerateAccountRecoveryCodes = defineEndpoint({
  method: "POST",
  path: `${root}/recovery-codes`,
  body: empty,
  response: z.object({ recoveryCodes, status: accountSecurityStatus }),
  maxRequestBytes: jsonBound,
});
