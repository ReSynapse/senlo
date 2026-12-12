import { asc, eq, sql } from "drizzle-orm";
import type { Database } from "./db/client.ts";
import { invitation, member, organization, user } from "./db/schema/index.ts";

/** Better Auth's default `membershipLimit`; larger workspaces take its own path. */
const MEMBER_LIMIT = 100;

/**
 * The active organization exactly as Better Auth's `get-full-organization` returns
 * it, read in one D1 batch instead of its three sequential reads (organization with
 * members and invitations, the members' users, the caller's membership). Returns
 * `undefined` whenever Better Auth's own endpoint must answer: no such organization,
 * a caller who is not a member, or more members than its limit.
 */
export async function readActiveOrganization(db: Database, organizationId: string, userId: string) {
  const [organizations, members, invitations] = await db.batch([
    db
      .select({
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        logo: organization.logo,
        createdAt: organization.createdAt,
        metadata: organization.metadata,
      })
      .from(organization)
      .where(eq(organization.id, organizationId))
      .limit(1),
    db
      .select({
        id: member.id,
        organizationId: member.organizationId,
        userId: member.userId,
        role: member.role,
        createdAt: member.createdAt,
        // No second `id` column: D1 batch rows are keyed by column name.
        name: user.name,
        email: user.email,
        image: user.image,
      })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.organizationId, organizationId))
      .orderBy(asc(sql`${member}.rowid`))
      .limit(MEMBER_LIMIT + 1),
    db
      .select()
      .from(invitation)
      .where(eq(invitation.organizationId, organizationId))
      .orderBy(asc(sql`${invitation}.rowid`)),
  ]);
  const found = organizations[0];
  if (!found || members.length > MEMBER_LIMIT || !members.some((m) => m.userId === userId))
    return undefined;
  return {
    ...found,
    invitations,
    members: members.map(({ name, email, image, ...rest }) => ({
      ...rest,
      user: { id: rest.userId, name, email, image },
    })),
  };
}
