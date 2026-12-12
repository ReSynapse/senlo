import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

/**
 * Addresses a workspace gives people on its verified domains (ADR 0190). The
 * granting workspace owns the domain; the person's mailbox lives in their own
 * workspace, so the granting admins never read it.
 */

/** People a workspace can hold addresses for at once during the beta. */
export const ADDRESS_GRANT_LIMIT = 10;
/** An unanswered invitation lapses after a week, like workspace invitations. */
export const ADDRESS_GRANT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const grantLocalPart = z
  .string()
  .trim()
  .toLowerCase()
  .min(1, "Choose an address name.")
  .max(64, "Use at most 64 characters.")
  .regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/, "Use letters, numbers and single dots or dashes.");

export const addressGrantState = z.enum(["pending", "active", "declined", "revoked", "expired"]);
export type AddressGrantState = z.output<typeof addressGrantState>;

export const addressGrantSchema = z.strictObject({
  id: z.string(),
  address: z.string(),
  name: z.string(),
  email: z.string(),
  state: addressGrantState,
  createdAt: z.number(),
  expiresAt: z.number(),
  decidedAt: z.number().nullable(),
});
export type AddressGrant = z.output<typeof addressGrantSchema>;

const grantDomain = z.strictObject({ id: z.string(), name: z.string() });

export const listAddressGrants = defineEndpoint({
  method: "GET",
  path: "/api/address-grants",
  response: z.strictObject({
    organizationId: z.string(),
    canManage: z.boolean(),
    /** Active domains this workspace owns, where it can give addresses. */
    domains: z.array(grantDomain),
    grants: z.array(addressGrantSchema),
    limit: z.number(),
  }),
});

export const addressGrantInput = z.strictObject({
  /** Pins the reviewed workspace; membership remains authority. */
  organizationId: z.string().min(1).max(64),
  domainId: z.string().min(1).max(64),
  localPart: grantLocalPart,
  name: z.string().trim().min(1, "Enter their name.").max(100),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .pipe(z.email("Enter the email address to send the invitation to.")),
});

export const createAddressGrant = defineEndpoint({
  method: "POST",
  path: "/api/address-grants",
  body: addressGrantInput,
  response: z.strictObject({ grant: addressGrantSchema }),
  status: 201,
});

const params = z.object({ id: z.string().min(1).max(64) });

export const revokeAddressGrant = defineEndpoint({
  method: "POST",
  path: "/api/address-grants/:id/revoke",
  params,
  body: z.strictObject({ organizationId: z.string().min(1).max(64) }),
  response: z.strictObject({ grant: addressGrantSchema }),
});

/** What the invited person reviews before accepting. */
export const addressGrantReviewSchema = z.strictObject({
  id: z.string(),
  address: z.string(),
  name: z.string(),
  workspace: z.string(),
  inviter: z.string(),
  expiresAt: z.number(),
});
export type AddressGrantReview = z.output<typeof addressGrantReviewSchema>;

export const reviewAddressGrant = defineEndpoint({
  method: "GET",
  path: "/api/address-grants/:id/review",
  params,
  response: addressGrantReviewSchema,
});

export const acceptAddressGrant = defineEndpoint({
  method: "POST",
  path: "/api/address-grants/:id/accept",
  params,
  body: z.strictObject({}),
  response: z.strictObject({
    /** The person's own workspace that now holds the mailbox. */
    organizationId: z.string(),
    mailboxId: z.string(),
    address: z.string(),
  }),
});

export const declineAddressGrant = defineEndpoint({
  method: "POST",
  path: "/api/address-grants/:id/decline",
  params,
  body: z.strictObject({}),
  response: z.strictObject({ declined: z.literal(true) }),
});
