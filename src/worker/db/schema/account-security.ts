import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { user, session } from "./auth.ts";

export const accountSecurityEnvironment = sqliteTable("account_security_environment", {
  id: text("id").primaryKey(),
  generation: text("generation").notNull(),
});

export const accountSecurity = sqliteTable("account_security", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  epoch: integer("epoch").notNull().default(0),
  changedAt: integer("changed_at").notNull().default(0),
  required: integer("required", { mode: "boolean" }).notNull().default(false),
  operatorBlocked: integer("operator_blocked", { mode: "boolean" }).notNull().default(false),
  factorReplacementRequired: integer("factor_replacement_required", { mode: "boolean" })
    .notNull()
    .default(false),
  credentialPending: text("credential_pending"),
  attemptsAt: integer("attempts_at").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  enrollmentStartTat: integer("enrollment_start_tat").notNull().default(0),
  proofMintTat: integer("proof_mint_tat").notNull().default(0),
  /** When the person last confirmed their passkeys and security keys are theirs. A
   * later credential or session revocation (`changed_at`) asks again (ADR 0234). */
  passkeyReviewedAt: integer("passkey_reviewed_at").notNull().default(0),
});

export const accountFactor = sqliteTable(
  "account_factor",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    securityGeneration: text("security_generation").notNull().default(""),
    generation: integer("generation").notNull().default(0),
    secret: text("secret"),
    recoveryCodes: text("recovery_codes"),
    lastStep: integer("last_step").notNull().default(-1),
    /** The stored authenticator key was never shown to anyone: the account enrolled
     * with a passkey or security key and has no authenticator app (ADR 0234). */
    totpUnissued: integer("totp_unissued", { mode: "boolean" }).notNull().default(false),
    pendingId: text("pending_id"),
    pendingSessionId: text("pending_session_id"),
    pendingSecret: text("pending_secret"),
    pendingRecoveryCodes: text("pending_recovery_codes"),
    pendingExpiresAt: integer("pending_expires_at"),
  },
  (table) => [index("account_factor_pending_expiry_idx").on(table.pendingExpiresAt, table.userId)],
);

export const accountSessionProtection = sqliteTable(
  "account_session_protection",
  {
    sessionId: text("session_id")
      .primaryKey()
      .references(() => session.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    securityGeneration: text("security_generation").notNull(),
    epoch: integer("epoch").notNull(),
    primaryAt: integer("primary_at"),
    primaryKind: text("primary_kind", { enum: ["password", "sso", "passkey"] }),
    factorAt: integer("factor_at"),
    factorGeneration: integer("factor_generation"),
    recoveryUntil: integer("recovery_until"),
    attemptsAt: integer("attempts_at").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    enrollmentStartTat: integer("enrollment_start_tat").notNull().default(0),
    proofMintTat: integer("proof_mint_tat").notNull().default(0),
  },
  (table) => [index("account_session_protection_user_idx").on(table.userId)],
);

export const accountActionProof = sqliteTable(
  "account_action_proof",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => session.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    securityGeneration: text("security_generation").notNull(),
    epoch: integer("epoch").notNull(),
    factorGeneration: integer("factor_generation").notNull(),
    method: text("method").notNull(),
    path: text("path").notNull(),
    bodySha256: text("body_sha256").notNull(),
    expiresAt: integer("expires_at").notNull(),
    consumedBy: text("consumed_by"),
  },
  (table) => [
    index("account_action_proof_session_idx").on(table.sessionId),
    index("account_action_proof_expiry_idx").on(table.expiresAt, table.id),
    index("account_action_proof_user_expiry_idx").on(table.userId, table.expiresAt, table.id),
  ],
);

/** WebAuthn credentials: passkeys and security keys (ADR 0234). Only accounts with a
 * factor row hold any. The public key verifies assertions; no secret is stored. */
export const accountPasskey = sqliteTable(
  "account_passkey",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** Base64url credential ID chosen by the authenticator. */
    credentialId: text("credential_id").notNull(),
    /** Base64url COSE public key. */
    publicKey: text("public_key").notNull(),
    counter: integer("counter").notNull().default(0),
    backupEligible: integer("backup_eligible", { mode: "boolean" }).notNull().default(false),
    backedUp: integer("backed_up", { mode: "boolean" }).notNull().default(false),
    /** Verified its user (PIN or biometric) when it was added, so it can sign in alone. */
    userVerifying: integer("user_verifying", { mode: "boolean" }).notNull().default(false),
    transports: text("transports").notNull().default("[]"),
    name: text("name").notNull(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
  },
  (table) => [
    uniqueIndex("account_passkey_credential_idx").on(table.credentialId),
    index("account_passkey_user_idx").on(table.userId, table.createdAt),
  ],
);
