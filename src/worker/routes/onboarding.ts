import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import * as cts from "../../core/contracts/onboarding.ts";
import type { AppEnv } from "../env.ts";
import {
  mailbox,
  mailboxSettingDefaults,
  member,
  publicAddressReservation,
} from "../db/schema/index.ts";
import {
  rateLimit,
  requireSession,
  requireMembership,
  requireAdmin,
  sessionUser,
} from "../middleware/session.ts";
import { publicMailDomain, publicSignupEnabled } from "../public-mail.ts";
import { humanCheckSettings } from "../human-check.ts";
import { publicSignupOpen } from "../signup-admission.ts";
import { seedMailboxCategories } from "../mail-service.ts";
import { SENDING_STOPPED } from "../operator-restrictions.ts";
import { handle } from "./handle.ts";
export function registrationRoutes(app: Hono<AppEnv>) {
  handle(
    app,
    cts.registrationInfo,
    rateLimit((e) => e.TELEMETRY_RATE_LIMITER, "registration"),
    (c) => ({
      publicSignup: publicSignupOpen(c.env),
      // Mirrors auth.ts: a private installation (an owner, or no open registration)
      // admits only its owner and owner-sponsored invitations, so nobody can sign up.
      signupOpen:
        publicSignupOpen(c.env) ||
        c.env.APP_ENV === "development" ||
        (c.env.UNSAFE_OPEN_REGISTRATION === "true" && !c.env.WORKSPACE_OWNER_EMAIL),
      domain: publicMailDomain(c.env) ?? null,
      turnstileSiteKey: humanCheckSettings(c.env)?.siteKey ?? null,
    }),
  );
}
export function onboardingRoutes(app: Hono<AppEnv>) {
  const guards = [requireSession, requireMembership] as const;
  handle(app, cts.getDefaultMailbox, ...guards, async (c) => {
    const [box] = await c.var.db
      .select()
      .from(mailbox)
      .where(
        and(eq(mailbox.organizationId, c.var.membership.organizationId), isNotNull(mailbox.userId)),
      )
      .limit(1);
    const domain = publicMailDomain(c.env) ?? null,
      user = sessionUser(c),
      canCreate =
        publicSignupEnabled(c.env) && !box && c.var.membership.role.split(",").includes("owner");
    // A name reserved at signup and not yet created anywhere (ADR 0172).
    const [held] =
      canCreate && domain
        ? await c.var.db
            .select({ address: publicAddressReservation.address })
            .from(publicAddressReservation)
            .where(
              and(
                eq(publicAddressReservation.userId, user.id),
                sql`NOT EXISTS (SELECT 1 FROM mailbox b WHERE b.address = ${publicAddressReservation.address})`,
              ),
            )
            .limit(1)
        : [];
    return {
      domain,
      canCreate,
      mailbox: box ?? null,
      dailySendLimit: cts.PUBLIC_MAIL_LIMITS.dailyMessages,
      reserved:
        held && held.address.endsWith(`@${domain}`)
          ? held.address.slice(0, -(domain!.length + 1))
          : null,
      verified: user.emailVerified,
    };
  });
  handle(
    app,
    cts.claimDefaultMailbox,
    ...guards,
    requireAdmin,
    rateLimit((e) => e.AUTH_RATE_LIMITER, "mailbox-claim"),
    async (c, { body }) => {
      const name = publicMailDomain(c.env),
        user = sessionUser(c),
        orgId = c.var.membership.organizationId;
      if (!publicSignupEnabled(c.env) || !name)
        throw new HTTPException(403, { message: "Public addresses are not enabled." });
      if (!user.emailVerified)
        throw new HTTPException(403, {
          message: "Verify your recovery email before choosing an address.",
        });
      if (!c.var.membership.role.split(",").includes("owner"))
        throw new HTTPException(403, {
          message: "Only the workspace owner can choose its default address.",
        });
      // An account in a stopped workspace claims no public address anywhere, so a new
      // workspace cannot carry on where the stopped one left off (ADR 0154).
      if (
        await c.var.accountSecurityDB
          .prepare(
            "SELECT 1 AS hit FROM member m WHERE m.user_id=? AND EXISTS(SELECT 1 FROM operator_restriction r WHERE r.kind='sending_stop' AND r.subject_id=m.organization_id AND r.lifted_at IS NULL) LIMIT 1",
          )
          .bind(user.id)
          .first()
      )
        throw new HTTPException(403, { message: SENDING_STOPPED });
      const address = `${body.localPart}@${name}`;
      const [existing] = await c.var.db
        .select()
        .from(mailbox)
        .where(and(eq(mailbox.organizationId, orgId), isNotNull(mailbox.userId)))
        .limit(1);
      if (existing && (existing.address !== address || existing.userId !== user.id))
        throw new HTTPException(409, { message: "This workspace already has a default address." });
      if (existing) {
        // Retire addresses allocated before reservations existed; exact retries stay idempotent.
        await c.var.db
          .insert(publicAddressReservation)
          .values({ address, userId: user.id, createdAt: Date.now() })
          .onConflictDoNothing();
        await seedMailboxCategories(c.var.db, orgId);
        return { mailbox: existing };
      }
      const owner = and(
        eq(member.organizationId, orgId),
        eq(member.userId, user.id),
        sql`instr(',' || ${member.role} || ',', ',owner,') > 0`,
      );
      // The permanent reservation and the mailbox commit in one batch. Address and account
      // uniqueness arbitrate simultaneous claims; membership is rechecked in the write.
      // A reservation outlives its workspace: a released address is never issued to another
      // account, and an account holds one public address. Its holder may reclaim it.
      await c.var.db.batch([
        c.var.db
          .insert(publicAddressReservation)
          .select(
            c.var.db
              .select({
                address: sql<string>`${address}`.as("address"),
                userId: member.userId,
                createdAt: sql<number>`${Date.now()}`.as("created_at"),
              })
              .from(member)
              .where(
                and(
                  owner,
                  sql`NOT EXISTS (SELECT 1 FROM mailbox b WHERE b.address = ${address} OR (b.organization_id = ${orgId} AND b.user_id IS NOT NULL))`,
                ),
              ),
          )
          .onConflictDoNothing(),
        c.var.db
          .insert(mailbox)
          .select(
            c.var.db
              .select({
                id: sql<string>`${crypto.randomUUID()}`.as("id"),
                organizationId: member.organizationId,
                userId: member.userId,
                address: sql<string>`${address}`.as("address"),
                name: sql<string>`${user.name || "My inbox"}`.as("name"),
                ...mailboxSettingDefaults,
              })
              .from(member)
              .where(
                and(
                  owner,
                  sql`EXISTS (SELECT 1 FROM public_address_reservation r WHERE r.address = ${address} AND r.user_id = ${user.id})`,
                ),
              ),
          )
          .onConflictDoNothing(),
      ]);
      const [saved] = await c.var.db
        .select()
        .from(mailbox)
        .where(and(eq(mailbox.organizationId, orgId), isNotNull(mailbox.userId)))
        .limit(1);
      if (!saved || saved.address !== address || saved.userId !== user.id) {
        const [held] = await c.var.db
          .select({ address: publicAddressReservation.address })
          .from(publicAddressReservation)
          .where(eq(publicAddressReservation.userId, user.id))
          .limit(1);
        throw new HTTPException(409, {
          message:
            held && held.address !== address
              ? `Your account already has a public address (${held.address}). Each account can have one.`
              : "This address is unavailable. Choose another address or refresh.",
        });
      }
      await seedMailboxCategories(c.var.db, orgId);
      c.var.event.set({ mailboxClaimed: true });
      return { mailbox: saved };
    },
  );
}
