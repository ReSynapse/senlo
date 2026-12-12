import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";
export const PUBLIC_MAIL_LIMITS = { dailyMessages: 50, recipientsPerMessage: 10 } as const;
/** Brand, staff and operational tokens, compared after removing separators and digits.
 * Long tokens are refused anywhere in an alias; short ones only as the whole alias,
 * so ordinary names such as "groot" or "steam" remain available. */
const reservedFragments = [
  "senlo",
  "resynapse",
  "admin",
  "support",
  "security",
  "billing",
  "postmaster",
  "hostmaster",
  "webmaster",
  "mailerdaemon",
  "noreply",
  "donotreply",
  "password",
  "verify",
  "verification",
  "official",
  "abuse",
];
const reservedNames = new Set([
  "account",
  "accounts",
  "contact",
  "help",
  "info",
  "mail",
  "email",
  "marketing",
  "privacy",
  "root",
  "sales",
  "staff",
  "system",
  "team",
]);
const leet: Record<string, string> = { "0": "o", "3": "e", "4": "a", "5": "s", "7": "t" };
/** Every comparison form of an alias: separators and digits removed, plus look-alike digits. */
function reservedForms(name: string) {
  const bare = name.replace(/[._-]/g, "");
  const mapped = (one: string) =>
    bare.replace(/[0-9]/g, (d) => (d === "1" ? one : (leet[d] ?? "")));
  return [bare.replace(/[0-9]/g, ""), mapped("i"), mapped("l")];
}
export function isReservedAlias(name: string) {
  return reservedForms(name.toLowerCase()).some(
    (form) => reservedNames.has(form) || reservedFragments.some((token) => form.includes(token)),
  );
}
export const publicAlias = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, "Use at least 3 characters.")
  .max(40)
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/, "Use letters, numbers, dots, hyphens or underscores.")
  .refine((name) => !isReservedAlias(name), "Choose another address.");
/** Public signup: the friends code and the address name, typed without its domain (ADR 0172). */
export const publicSignUpFields = z.object({
  inviteCode: z.string().trim().min(1, "Enter your friends code.").max(200),
  localPart: publicAlias,
});
export const registrationInfo = defineEndpoint({
  method: "GET",
  path: "/api/registration",
  response: z.object({
    publicSignup: z.boolean(),
    /** Whether anyone can create an account here. A single-owner installation says
     * no; the apps then hide Create an account (ADR 0254). */
    signupOpen: z.boolean(),
    domain: z.string().nullable(),
    /** Public Turnstile site key; null when signup has no human check. */
    turnstileSiteKey: z.string().nullable(),
  }),
});
export const defaultMailboxSchema = z.object({
  id: z.string(),
  address: z.string(),
  name: z.string(),
});
export const getDefaultMailbox = defineEndpoint({
  method: "GET",
  path: "/api/mailboxes/default",
  response: z.object({
    domain: z.string().nullable(),
    canCreate: z.boolean(),
    mailbox: defaultMailboxSchema.nullable(),
    dailySendLimit: z.number(),
    /** The address name this account reserved at signup and has not created yet (ADR 0172). */
    reserved: z.string().nullable(),
    /** Whether the account's recovery email is verified, which creating an address needs. */
    verified: z.boolean(),
  }),
});
export const claimDefaultMailbox = defineEndpoint({
  method: "POST",
  path: "/api/mailboxes/default",
  body: z.object({ localPart: publicAlias }),
  response: z.object({ mailbox: defaultMailboxSchema }),
  status: 201,
});
