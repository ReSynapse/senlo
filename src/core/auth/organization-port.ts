import { ApiError } from "../api/client.ts";
import {
  fullOrganizationSchema,
  invitationDetailsSchema,
  organizationSummarySchema,
  type FullOrganization,
  type InvitationDetails,
  type OrganizationSummary,
  type Role,
} from "../contracts/organizations.ts";
import { z } from "zod";

/** Organization operations the models need, independent of platform. */
export interface OrganizationPort {
  list(): Promise<OrganizationSummary[]>;
  /** The session's active organization with members and pending invitations. */
  active(): Promise<FullOrganization | null>;
  setActive(organizationId: string): Promise<void>;
  create(name: string): Promise<OrganizationSummary>;
  invite(email: string, role: Role, organizationId: string): Promise<void>;
  cancelInvitation(invitationId: string): Promise<void>;
  removeMember(memberIdOrEmail: string, organizationId: string): Promise<void>;
  updateRole(memberId: string, role: Role, organizationId: string): Promise<void>;
  leave(organizationId: string): Promise<void>;
  getInvitation(invitationId: string): Promise<InvitationDetails>;
  acceptInvitation(invitationId: string): Promise<void>;
  rejectInvitation(invitationId: string): Promise<void>;
}

type Result<T = unknown> = Promise<{
  data: T | null;
  error: { status: number; message?: string; code?: string } | null;
}>;

/** The slice of Better Auth's `organizationClient()` methods this port uses. */
export interface BetterAuthOrganizationClientLike {
  organization: {
    list(): Result;
    getFullOrganization(): Result;
    setActive(input: { organizationId: string }): Result;
    create(input: { name: string; slug: string }): Result;
    inviteMember(input: { email: string; role: Role; organizationId: string }): Result;
    cancelInvitation(input: { invitationId: string }): Result;
    removeMember(input: { memberIdOrEmail: string; organizationId: string }): Result;
    updateMemberRole(input: { memberId: string; role: Role; organizationId: string }): Result;
    leave(input: { organizationId: string }): Result;
    getInvitation(input: { query: { id: string } }): Result;
    acceptInvitation(input: { invitationId: string }): Result;
    rejectInvitation(input: { invitationId: string }): Result;
  };
}

async function unwrap(result: Result): Promise<unknown> {
  let outcome: Awaited<Result>;
  try {
    outcome = await result;
  } catch (caught) {
    if (caught instanceof ApiError) throw caught;
    if (caught instanceof Error && caught.name === "AbortError") throw caught;
    throw new ApiError(0, "network_error", "Could not reach the server.");
  }
  if (outcome.error) {
    const { status, code, message } = outcome.error;
    throw new ApiError(
      status,
      code?.toLowerCase() ?? "organization_error",
      message ?? "Request failed.",
    );
  }
  return outcome.data;
}

function slugify(name: string) {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  // A random suffix keeps slugs unique without a check-then-create race.
  return `${base || "team"}-${Math.random().toString(36).slice(2, 8)}`;
}

export function betterAuthOrganizationPort(
  client: BetterAuthOrganizationClientLike,
): OrganizationPort {
  const org = client.organization;
  return {
    async list() {
      return z.array(organizationSummarySchema).parse(await unwrap(org.list()));
    },
    async active() {
      const data = await unwrap(org.getFullOrganization());
      return data ? fullOrganizationSchema.parse(data) : null;
    },
    async setActive(organizationId) {
      await unwrap(org.setActive({ organizationId }));
    },
    async create(name) {
      return organizationSummarySchema.parse(
        await unwrap(org.create({ name, slug: slugify(name) })),
      );
    },
    async invite(email, role, organizationId) {
      await unwrap(org.inviteMember({ email, role, organizationId }));
    },
    async cancelInvitation(invitationId) {
      await unwrap(org.cancelInvitation({ invitationId }));
    },
    async removeMember(memberIdOrEmail, organizationId) {
      await unwrap(org.removeMember({ memberIdOrEmail, organizationId }));
    },
    async updateRole(memberId, role, organizationId) {
      await unwrap(org.updateMemberRole({ memberId, role, organizationId }));
    },
    async leave(organizationId) {
      await unwrap(org.leave({ organizationId }));
    },
    async getInvitation(invitationId) {
      return invitationDetailsSchema.parse(
        await unwrap(org.getInvitation({ query: { id: invitationId } })),
      );
    },
    async acceptInvitation(invitationId) {
      await unwrap(org.acceptInvitation({ invitationId }));
    },
    async rejectInvitation(invitationId) {
      await unwrap(org.rejectInvitation({ invitationId }));
    },
  };
}
