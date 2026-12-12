import { z } from "zod";

// Shapes the app reads from Better Auth's organization endpoints. Parsing
// keeps only these fields and normalizes dates, whichever client fetched them.

const isoDate = z
  .union([z.string(), z.date()])
  .transform((value) => (value instanceof Date ? value : new Date(value)).toISOString());

export const ROLES = ["owner", "admin", "member"] as const;
export const roleSchema = z.enum(ROLES);
export type Role = z.infer<typeof roleSchema>;
export const INVITE_ROLES = ["admin", "member"] as const satisfies readonly Role[];

export const organizationSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
});
export type OrganizationSummary = z.infer<typeof organizationSummarySchema>;

export const memberSchema = z.object({
  id: z.string(),
  userId: z.string(),
  role: z.string(),
  user: z.object({ name: z.string(), email: z.string() }),
});
export type Member = z.infer<typeof memberSchema>;

export const pendingInvitationSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: z
    .string()
    .nullable()
    .transform((role) => role ?? "member"),
  status: z.string(),
  expiresAt: isoDate,
});
export type PendingInvitation = z.infer<typeof pendingInvitationSchema>;

export const fullOrganizationSchema = organizationSummarySchema.extend({
  members: z.array(memberSchema),
  invitations: z.array(pendingInvitationSchema),
});
export type FullOrganization = z.infer<typeof fullOrganizationSchema>;

export const invitationDetailsSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: z
    .string()
    .nullable()
    .transform((role) => role ?? "member"),
  status: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  inviterEmail: z.string(),
  expiresAt: isoDate,
});
export type InvitationDetails = z.infer<typeof invitationDetailsSchema>;

export const inviteInput = z.object({
  email: z.email("Enter a valid email address."),
  role: z.enum(INVITE_ROLES),
});

export const createOrganizationInput = z.object({
  name: z.string().trim().min(2, "Use at least 2 characters.").max(60),
});

/** Roles can be stored as "admin,member"; any listed role counts. */
export function hasRole(role: string | undefined, ...wanted: Role[]): boolean {
  return (role ?? "").split(",").some((part) => (wanted as string[]).includes(part.trim()));
}
