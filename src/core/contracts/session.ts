import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

// The signed-in user as the product sees it. Better Auth owns the auth routes
// under /api/auth/*; this endpoint is the product's own view of "who am I".

export const sessionUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
});

export type SessionUser = z.infer<typeof sessionUserSchema>;

export const getMe = defineEndpoint({
  method: "GET",
  path: "/api/me",
  response: z.object({ user: sessionUserSchema }),
});

/** The account's display name, as sign-up accepts it. */
export const accountName = z.string().trim().min(1, "Enter your name.").max(100);

/** Better Auth's own route; the Worker admits only `{ name }` (ADR 0188). */
export const updateAccountName = defineEndpoint({
  method: "POST",
  path: "/api/auth/update-user",
  body: z.object({ name: accountName }).strict(),
  response: z.object({ status: z.boolean() }),
});

export const signUpInput = z.object({
  name: accountName,
  email: z.email("Enter a valid email address."),
  password: z.string().min(10, "Use at least 10 characters.").max(128),
  /** The published terms version the person reviewed and accepted (ADR 0153). */
  termsVersion: z.string().max(32).optional(),
  /** Public signup: the friends code and the chosen address name (ADR 0172). */
  inviteCode: z.string().max(200).optional(),
  localPart: z.string().max(80).optional(),
  /** An invited person's own pending invitation, which stands in for the friends code. */
  invitationId: z.string().max(64).optional(),
  /** A pending address grant for this email (ADR 0190), which also stands in for the code. */
  addressGrantId: z.string().max(64).optional(),
});

/** A private installation without published terms has no version to accept. */
export const webSignUpInput = (requireTerms: boolean) =>
  signUpInput.omit({ termsVersion: true, invitationId: true, addressGrantId: true }).extend({
    acceptTerms: z
      .boolean()
      .refine((value) => !requireTerms || value, "Accept the terms to create an account."),
    inviteCode: z.string(),
    localPart: z.string(),
  });

export const signInInput = z.object({
  email: z.email("Enter a valid email address."),
  password: z.string().min(1, "Enter your password."),
});

export const forgotPasswordInput = z.object({ email: z.email("Enter a valid email address.") });

/** Existing Better Auth verification route owns delivery and account lookup. */
export const verificationEmailInput = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address.").max(254)),
});

export const resetPasswordInput = z.object({
  password: z.string().min(10, "Use at least 10 characters.").max(128),
});

export type SignUpInput = z.infer<typeof signUpInput>;
export type SignInInput = z.infer<typeof signInInput>;
