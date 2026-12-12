import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, count, desc, eq, gt, inArray, isNotNull, lte, or } from "drizzle-orm";
import * as cts from "../../core/contracts/address-grants.ts";
import type { AppEnv } from "../env.ts";
import {
  rateLimit,
  requireAdmin,
  requireMembership,
  requireSession,
  sessionUser,
} from "../middleware/session.ts";
import { handle } from "./handle.ts";
import {
  addressGrant,
  domain,
  domainClaim,
  mailbox,
  organization,
  publicAddressReservation,
  user,
} from "../db/schema/index.ts";
import { isPlatformDomain } from "../public-mail.ts";
import { SENDING_STOPPED, sendingStopped } from "../operator-restrictions.ts";
import * as templates from "../email/templates.ts";
import { createPersonalOrganization } from "../auth.ts";
import { seedMailboxCategories } from "../mail-service.ts";
import { errorSummary } from "../observability/log.ts";

/** Grants one person may send per 24 hours, across workspaces (like invitations). */
const DAILY_GRANT_QUOTA = 50;
const OWNER = `instr(','||role||',',',owner,')>0`;

type Row = typeof addressGrant.$inferSelect;

function view(row: Row, now = Date.now()): cts.AddressGrant {
  return {
    id: row.id,
    address: row.address,
    name: row.name,
    email: row.email,
    state: row.state === "pending" && row.expiresAt <= now ? "expired" : row.state,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    decidedAt: row.decidedAt,
  };
}

const isAdmin = (role: string) =>
  role.split(",").some((part) => ["owner", "admin"].includes(part.trim()));

/** Active, currently claimed custom domains this workspace owns. */
async function grantableDomains(c: Context<AppEnv>, organizationId: string) {
  const rows = await c.var.db
    .select({ id: domain.id, name: domain.name })
    .from(domain)
    .innerJoin(
      domainClaim,
      and(eq(domainClaim.domainId, domain.id), eq(domainClaim.name, domain.name)),
    )
    .where(and(eq(domain.organizationId, organizationId), eq(domain.state, "active")))
    .orderBy(domain.name);
  return rows.filter((row) => !isPlatformDomain(c.env, row.name));
}

function pinned(c: Context<AppEnv>, organizationId: string) {
  if (organizationId !== c.var.membership.organizationId)
    throw new HTTPException(409, { message: "Your workspace changed. Review it again." });
}

const unavailable = () =>
  new HTTPException(404, { message: "This invitation is no longer available." });

/** The invited person's own pending, unexpired grant. Verified identity is required. */
async function invitedGrant(c: Context<AppEnv>, id: string) {
  const person = sessionUser(c);
  if (!person.emailVerified)
    throw new HTTPException(403, {
      message: "Confirm your email address before accepting this address.",
    });
  const [row] = await c.var.db
    .select()
    .from(addressGrant)
    .where(
      and(
        eq(addressGrant.id, id),
        eq(addressGrant.email, person.email.toLowerCase()),
        eq(addressGrant.state, "pending"),
        gt(addressGrant.expiresAt, Date.now()),
      ),
    )
    .limit(1);
  if (!row) throw unavailable();
  return { row, person };
}

/** The person's own workspace for the mailbox: their oldest owned one outside the granting
 * workspace, or a new personal one. Admins of the granting workspace never see it. */
async function homeWorkspace(
  c: Context<AppEnv>,
  person: { id: string; name: string },
  grantor: string,
) {
  const row = await c.env.DB.prepare(
    `SELECT organization_id FROM member WHERE user_id=? AND organization_id!=? AND ${OWNER}
     ORDER BY created_at ASC LIMIT 1`,
  )
    .bind(person.id, grantor)
    .first<{ organization_id: string }>();
  return row?.organization_id ?? (await createPersonalOrganization(c.var.db, person));
}

// ADR 0190: a workspace that owns a verified domain gives people their own addresses.
export function addressGrantRoutes(app: Hono<AppEnv>) {
  handle(app, cts.listAddressGrants, requireSession, requireMembership, async (c) => {
    const { organizationId, role } = c.var.membership;
    const canManage = isAdmin(role);
    const grants = canManage
      ? await c.var.db
          .select()
          .from(addressGrant)
          .where(eq(addressGrant.organizationId, organizationId))
          .orderBy(desc(addressGrant.createdAt))
          .limit(100)
      : [];
    return {
      organizationId,
      canManage,
      domains: canManage ? await grantableDomains(c, organizationId) : [],
      grants: grants.map((row) => view(row)),
      limit: cts.ADDRESS_GRANT_LIMIT,
    };
  });

  handle(
    app,
    cts.createAddressGrant,
    requireSession,
    requireMembership,
    requireAdmin,
    rateLimit((e) => e.AUTH_RATE_LIMITER, "address-grant"),
    async (c, { body }) => {
      pinned(c, body.organizationId);
      const organizationId = c.var.membership.organizationId,
        inviter = sessionUser(c),
        now = Date.now();
      if (!inviter.emailVerified)
        throw new HTTPException(403, {
          message: "Confirm your email address before giving addresses.",
        });
      if (await sendingStopped(c.var.accountSecurityDB, organizationId))
        throw new HTTPException(403, { message: SENDING_STOPPED });
      const target = (await grantableDomains(c, organizationId)).find(
        (row) => row.id === body.domainId,
      );
      if (!target)
        throw new HTTPException(422, { message: "Finish the domain’s mail setup first." });
      const address = `${body.localPart}@${target.name}`;
      // An unanswered invitation lapses; its address is free again.
      await c.var.db
        .update(addressGrant)
        .set({ state: "expired", decidedAt: now })
        .where(and(eq(addressGrant.state, "pending"), lte(addressGrant.expiresAt, now)));
      const [held] = await c.var.db
        .select({ value: count() })
        .from(addressGrant)
        .where(
          and(
            eq(addressGrant.organizationId, organizationId),
            or(
              eq(addressGrant.state, "pending"),
              and(eq(addressGrant.state, "active"), isNotNull(addressGrant.mailboxId)),
            ),
          ),
        );
      if ((held?.value ?? 0) >= cts.ADDRESS_GRANT_LIMIT)
        throw new HTTPException(409, {
          message: `A workspace can give up to ${cts.ADDRESS_GRANT_LIMIT} addresses during the beta.`,
        });
      const [sent] = await c.var.db
        .select({ value: count() })
        .from(addressGrant)
        .where(
          and(
            eq(addressGrant.inviterId, inviter.id),
            gt(addressGrant.createdAt, now - 24 * 60 * 60 * 1000),
          ),
        );
      if ((sent?.value ?? 0) >= DAILY_GRANT_QUOTA)
        throw new HTTPException(429, {
          message: "Daily invitation limit reached. Try again tomorrow.",
        });
      const [taken] = await c.var.db
        .select({ id: mailbox.id })
        .from(mailbox)
        .where(eq(mailbox.address, address))
        .limit(1);
      const [reserved] = await c.var.db
        .select({ address: publicAddressReservation.address })
        .from(publicAddressReservation)
        .where(eq(publicAddressReservation.address, address))
        .limit(1);
      if (taken || reserved)
        throw new HTTPException(409, { message: "That address is taken. Choose another name." });
      const [row] = await c.var.db
        .insert(addressGrant)
        .values({
          id: crypto.randomUUID(),
          organizationId,
          domainId: target.id,
          address,
          name: body.name,
          email: body.email,
          inviterId: inviter.id,
          createdAt: now,
          expiresAt: now + cts.ADDRESS_GRANT_TTL_MS,
        })
        .onConflictDoNothing()
        .returning();
      if (!row)
        throw new HTTPException(409, { message: "That address is taken. Choose another name." });
      const [org] = await c.var.db
        .select({ name: organization.name })
        .from(organization)
        .where(eq(organization.id, organizationId))
        .limit(1);
      const url = `${c.env.APP_URL || new URL(c.req.url).origin}/accept-address/${encodeURIComponent(row.id)}`;
      const message = templates.addressGrant(
        c.env.PRODUCT_DISPLAY_NAME || c.env.PRODUCT_NAME,
        row.email,
        url,
        {
          organization: org?.name ?? "A workspace",
          inviter: inviter.name || "A teammate",
          address,
        },
      );
      const provider = c.var.email.provider;
      const task = c.var.email
        .send(message)
        .then(() => c.var.log.info("email.sent", { template: message.template, provider }))
        .catch((error: unknown) =>
          c.var.log.error("email.failed", {
            template: message.template,
            provider,
            ...errorSummary(error),
          }),
        );
      try {
        c.executionCtx.waitUntil(task);
      } catch {
        await task; // No ExecutionContext outside the Workers runtime (tests).
      }
      c.var.event.set({ addressGrant: "created" });
      return { grant: view(row, now) };
    },
  );

  handle(
    app,
    cts.revokeAddressGrant,
    requireSession,
    requireMembership,
    requireAdmin,
    async (c, { params, body }) => {
      pinned(c, body.organizationId);
      const organizationId = c.var.membership.organizationId;
      const [row] = await c.var.db
        .update(addressGrant)
        .set({ state: "revoked", decidedAt: Date.now() })
        .where(
          and(
            eq(addressGrant.id, params.id),
            eq(addressGrant.organizationId, organizationId),
            inArray(addressGrant.state, ["pending", "active"]),
          ),
        )
        .returning();
      if (!row) throw new HTTPException(404, { message: "This address is no longer given out." });
      c.var.event.set({ addressGrant: "revoked" });
      return { grant: view(row) };
    },
  );

  handle(app, cts.reviewAddressGrant, requireSession, async (c, { params }) => {
    const { row } = await invitedGrant(c, params.id);
    const [workspace] = await c.var.db
      .select({ name: organization.name })
      .from(organization)
      .where(eq(organization.id, row.organizationId))
      .limit(1);
    const [inviter] = row.inviterId
      ? await c.var.db
          .select({ name: user.name })
          .from(user)
          .where(eq(user.id, row.inviterId))
          .limit(1)
      : [];
    return {
      id: row.id,
      address: row.address,
      name: row.name,
      workspace: workspace?.name ?? "A workspace",
      inviter: inviter?.name || "A teammate",
      expiresAt: row.expiresAt,
    };
  });

  handle(
    app,
    cts.acceptAddressGrant,
    requireSession,
    rateLimit((e) => e.AUTH_RATE_LIMITER, "address-grant-accept"),
    async (c, { params }) => {
      const { row, person } = await invitedGrant(c, params.id);
      const home = await homeWorkspace(c, person, row.organizationId),
        mailboxId = crypto.randomUUID(),
        now = Date.now();
      // The granted mailbox becomes the workspace default only when that leaves no senlo
      // address waiting to be created there (a name reserved at signup, ADR 0172).
      // One transaction: the mailbox exists only with an active grant, and only while the
      // invitation is still pending, the domain is still the grantor's and the person
      // still owns the home workspace. The address's unique index arbitrates races.
      await c.env.DB.batch([
        c.env.DB.prepare(
          `INSERT OR IGNORE INTO mailbox(id, organization_id, user_id, address, name)
           SELECT ?, ?, CASE WHEN EXISTS(SELECT 1 FROM mailbox x WHERE x.organization_id=? AND x.user_id IS NOT NULL)
               OR EXISTS(SELECT 1 FROM public_address_reservation r WHERE r.user_id=?
                 AND NOT EXISTS(SELECT 1 FROM mailbox y WHERE y.address=r.address))
             THEN NULL ELSE ? END, g.address, g.name
           FROM address_grant g
           JOIN mail_domain d ON d.id=g.domain_id AND d.organization_id=g.organization_id AND d.state='active'
           JOIN domain_claim dc ON dc.domain_id=d.id AND dc.name=d.name
           WHERE g.id=? AND g.state='pending' AND g.expires_at>? AND g.email=?
             AND EXISTS(SELECT 1 FROM member WHERE organization_id=? AND user_id=? AND ${OWNER})`,
        ).bind(
          mailboxId,
          home,
          home,
          person.id,
          person.id,
          row.id,
          now,
          row.email,
          home,
          person.id,
        ),
        c.env.DB.prepare(
          `UPDATE address_grant SET state='active', user_id=?, mailbox_id=?, decided_at=?
           WHERE id=? AND state='pending'
             AND EXISTS(SELECT 1 FROM mailbox b WHERE b.id=? AND b.address=address_grant.address)`,
        ).bind(person.id, mailboxId, now, row.id, mailboxId),
      ]);
      const [accepted] = await c.var.db
        .select({ state: addressGrant.state, mailboxId: addressGrant.mailboxId })
        .from(addressGrant)
        .where(eq(addressGrant.id, row.id))
        .limit(1);
      if (accepted?.state !== "active" || accepted.mailboxId !== mailboxId) {
        if (accepted?.state !== "pending") throw unavailable();
        throw new HTTPException(409, {
          message: "This address can’t be set up right now. Ask the workspace to check its domain.",
        });
      }
      await seedMailboxCategories(c.var.db, home);
      c.var.event.set({ addressGrant: "accepted", organizationId: home });
      return { organizationId: home, mailboxId, address: row.address };
    },
  );

  handle(app, cts.declineAddressGrant, requireSession, async (c, { params }) => {
    const { row } = await invitedGrant(c, params.id);
    const [declined] = await c.var.db
      .update(addressGrant)
      .set({ state: "declined", decidedAt: Date.now() })
      .where(and(eq(addressGrant.id, row.id), eq(addressGrant.state, "pending")))
      .returning({ id: addressGrant.id });
    if (!declined) throw unavailable();
    c.var.event.set({ addressGrant: "declined" });
    return { declined: true as const };
  });
}

/** Pending grants hold their address against new domain mailboxes too. */
export async function addressHeldByGrant(c: Context<AppEnv>, address: string) {
  const [row] = await c.var.db
    .select({ id: addressGrant.id })
    .from(addressGrant)
    .where(
      and(
        eq(addressGrant.address, address),
        eq(addressGrant.state, "pending"),
        gt(addressGrant.expiresAt, Date.now()),
      ),
    )
    .limit(1);
  return Boolean(row);
}
