import type { Context, Hono, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, eq, or, inArray, isNull, sql } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { createPolarCore, webhooks } from "@polar-sh/sdk/2026-10";
import { createCheckouts } from "@polar-sh/sdk/2026-10/services/checkouts";
import * as cts from "../../core/contracts/domains.ts";
import {
  domain,
  domainClaim,
  domainOrder,
  domainPurchaseLock,
  mailbox,
} from "../db/schema/index.ts";
import type { AppEnv } from "../env.ts";
import {
  requireSession,
  requireMembership,
  requireAdmin,
  rateLimit,
  sessionUser,
} from "../middleware/session.ts";
import {
  createDomainProvider,
  DOMAIN_CHECKOUT_LIMITS,
  DOMAIN_CHECKOUT_TTL_MS,
  DOMAIN_UNVERIFIED_LIMIT,
  domainView,
  expireDomainCheckouts,
  getOwnedDomain,
  fulfillDomainOrder,
  guardDomainProvider,
  holdUnconfirmedDomainPayment,
  type DomainFactory,
} from "../domains.ts";
import { handle } from "./handle.ts";
import { addressHeldByGrant } from "./address-grants.ts";
import { isPlatformDomain, publicMailDomain } from "../public-mail.ts";
import { assertLiveService } from "../recovery-mode.ts";
import { createMailSetupInspector, type MailSetupFactory } from "../mail-setup.ts";
import { SECURITY_NOW_SQL } from "../account-security-clock.ts";

export function domainRoutes(
  app: Hono<AppEnv>,
  factory: DomainFactory = createDomainProvider,
  mailSetup: MailSetupFactory = createMailSetupInspector,
) {
  const live: MiddlewareHandler<AppEnv> = async (c, next) => {
    assertLiveService(c.env);
    await next();
  };
  const guards = [live, requireSession, requireMembership] as const;
  const admin = [
    ...guards,
    requireAdmin,
    rateLimit((e) => e.AUTH_RATE_LIMITER, "domains"),
  ] as const;
  const availableProvider = (env: AppEnv["Bindings"]) => {
    assertLiveService(env);
    const p = factory(env);
    return p ? guardDomainProvider(env, p) : null;
  };
  const provider = (env: AppEnv["Bindings"]) => {
    const p = availableProvider(env);
    if (!p)
      throw new HTTPException(503, {
        message:
          "Domain services are not connected yet. Configure Cloudflare Registrar to continue.",
      });
    return p;
  };
  const purchasable = (env: AppEnv["Bindings"]) =>
    Boolean(
      availableProvider(env) &&
      env.DOMAIN_PURCHASE_ENABLED === "true" &&
      env.POLAR_DOMAIN_PRODUCT_ID &&
      env.POLAR_ACCESS_TOKEN &&
      env.POLAR_DOMAIN_WEBHOOK_SECRET,
    );
  handle(app, cts.listDomains, ...guards, async (c) => ({
    domains: (
      await c.var.db
        .select()
        .from(domain)
        .where(eq(domain.organizationId, c.var.membership.organizationId))
    ).map(domainView),
    registrarAvailable: Boolean(availableProvider(c.env)),
    purchaseAvailable: purchasable(c.env),
    defaultDomain: publicMailDomain(c.env) || c.env.MAIL_DOMAIN || "example.org",
    mailSetupDomains: [...(mailSetup(c.env)?.domains ?? [])],
  }));
  handle(app, cts.listDomainOrders, ...guards, async (c) => ({
    orders: await c.var.db
      .select({
        id: domainOrder.id,
        domainId: domainOrder.domainId,
        amount: domainOrder.amount,
        currency: domainOrder.currency,
        state: domainOrder.state,
        createdAt: domainOrder.createdAt,
      })
      .from(domainOrder)
      .where(eq(domainOrder.organizationId, c.var.membership.organizationId)),
  }));
  handle(app, cts.refreshDomainOrder, ...admin, async (c, { params }) => {
    const [order] = await c.var.db
      .select()
      .from(domainOrder)
      .where(
        and(
          eq(domainOrder.id, params.id),
          eq(domainOrder.organizationId, c.var.membership.organizationId),
        ),
      )
      .limit(1);
    if (!order) throw new HTTPException(404, { message: "Domain order not found." });
    if (order.state === "paid" && !purchasable(c.env))
      throw new HTTPException(503, {
        message: "Domain purchases are not enabled in this environment.",
      });
    if (["paid", "registering", "action_required"].includes(order.state))
      await fulfillDomainOrder(c.var.db, c.env, provider(c.env), order.id);
    return { received: true as const };
  });
  handle(app, cts.connectDomain, ...admin, async (c, { body }) => {
    if (
      isPlatformDomain(c.env, body.name) ||
      (!c.env.WORKSPACE_OWNER_EMAIL && body.name === (c.env.MAIL_DOMAIN || "example.org"))
    )
      throw new HTTPException(409, {
        message: "This is the default domain. Your account already has an address here.",
      });
    const orgId = c.var.membership.organizationId,
      id = crypto.randomUUID();
    const unverified = sql`(SELECT count(*) FROM mail_domain d WHERE d.organization_id = ${orgId} AND d.state = 'pending')`;
    // The bound is part of the insert, so parallel requests cannot pass it.
    await c.var.db
      .run(sql`INSERT INTO mail_domain (id,organization_id,name,verification_token,created_at)
      SELECT ${id},${orgId},${body.name},${crypto.randomUUID()},${new Date().toISOString()}
      WHERE ${unverified} < ${DOMAIN_UNVERIFIED_LIMIT}
      ON CONFLICT DO NOTHING`);
    const [row] = await c.var.db.select().from(domain).where(eq(domain.id, id)).limit(1);
    if (row) return { domain: domainView(row) };
    const [existing] = await c.var.db
      .select({ id: domain.id })
      .from(domain)
      .where(and(eq(domain.organizationId, orgId), eq(domain.name, body.name)))
      .limit(1);
    if (existing)
      throw new HTTPException(409, {
        message: "This domain is already in your workspace.",
      });
    throw new HTTPException(429, {
      message: `This workspace has ${DOMAIN_UNVERIFIED_LIMIT} domains waiting for verification. Verify one before adding another.`,
    });
  });
  const externalAuthority = (
    c: Context<AppEnv>,
    row: Awaited<ReturnType<typeof getOwnedDomain>>,
    requireClaim: boolean,
  ) => sql`EXISTS (
    SELECT 1 FROM mail_domain d JOIN member m ON m.organization_id = d.organization_id JOIN user u ON u.id = m.user_id JOIN session s ON s.user_id=u.id
    WHERE d.id = ${row.id} AND d.organization_id = ${c.var.membership.organizationId} AND d.name = ${row.name}
      AND d.verification_token = ${row.token} AND d.state = ${row.state} AND m.user_id = ${sessionUser(c).id} AND u.email_verified = 1
      AND s.id = ${c.var.session?.session.id ?? ""} AND s.active_organization_id = ${row.organizationId} AND s.expires_at > ${sql.raw(SECURITY_NOW_SQL)}
      AND (${c.var.securityWriteScope ? 1 : 0} = 1 OR EXISTS (SELECT 1 FROM account_security a LEFT JOIN account_factor f ON f.user_id=a.user_id
        WHERE a.user_id=s.user_id AND a.required=0 AND a.operator_blocked=0 AND a.factor_replacement_required=0 AND a.credential_pending IS NULL AND f.secret IS NULL))
      AND (instr(',' || m.role || ',', ',owner,') > 0 OR instr(',' || m.role || ',', ',admin,') > 0)
      AND (${requireClaim ? 1 : 0} = 0 OR EXISTS (SELECT 1 FROM domain_claim claim WHERE claim.domain_id = d.id AND claim.name = d.name))
      AND NOT EXISTS (SELECT 1 FROM domain_claim claim WHERE claim.name = d.name AND claim.domain_id != d.id)
  )`;
  async function assertExternalAuthority(
    c: Context<AppEnv>,
    row: Awaited<ReturnType<typeof getOwnedDomain>>,
    claim: boolean,
  ) {
    assertLiveService(c.env);
    await c.env.securityDispatch?.();
    assertLiveService(c.env);
    const scope = c.var.securityWriteScope?.predicate();
    const local =
      "EXISTS(SELECT 1 FROM account_security a LEFT JOIN account_factor f ON f.user_id=a.user_id WHERE a.user_id=s.user_id AND a.required=0 AND a.operator_blocked=0 AND a.factor_replacement_required=0 AND a.credential_pending IS NULL AND f.secret IS NULL)";
    const current = await c.var.accountSecurityDB
      .prepare(`SELECT 1 AS allowed FROM session s
      JOIN user u ON u.id=s.user_id JOIN member m ON m.user_id=s.user_id AND m.organization_id=s.active_organization_id
      JOIN mail_domain d ON d.organization_id=m.organization_id
      WHERE s.id=? AND s.user_id=? AND s.active_organization_id=? AND s.expires_at>${SECURITY_NOW_SQL}
        AND d.id=? AND d.name=? AND d.verification_token=? AND d.state=? AND u.email_verified=1
        AND (instr(','||m.role||',',',owner,')>0 OR instr(','||m.role||',',',admin,')>0)
        AND (?=0 OR EXISTS(SELECT 1 FROM domain_claim claim WHERE claim.domain_id=d.id AND claim.name=d.name))
        AND NOT EXISTS(SELECT 1 FROM domain_claim claim WHERE claim.name=d.name AND claim.domain_id!=d.id)
        AND (${scope?.sql ?? local}) LIMIT 1`)
      .bind(
        c.var.session?.session.id ?? "",
        sessionUser(c).id,
        c.var.membership.organizationId,
        row.id,
        row.name,
        row.token,
        row.state,
        claim ? 1 : 0,
        ...(scope?.params ?? []),
      )
      .first<{ allowed: number }>();
    assertLiveService(c.env);
    if (!current?.allowed)
      throw new HTTPException(409, {
        message: "Domain ownership or administrator access changed. Refresh before trying again.",
      });
  }
  handle(app, cts.verifyDomain, ...admin, async (c, { params }) => {
    const row = await getOwnedDomain(c.var.db, c.var.membership.organizationId, params.id);
    if (isPlatformDomain(c.env, row.name))
      throw new HTTPException(409, { message: "This domain is managed by ReSynapse Mail." });
    const inspector = mailSetup({
      ...c.env,
      securityDispatch: () => assertExternalAuthority(c, row, false),
    });
    if (inspector?.domains.includes(row.name)) {
      await assertExternalAuthority(c, row, false);
      const owned = await inspector.ownership(row.name, row.token);
      await assertExternalAuthority(c, row, false);
      if (!owned)
        throw new HTTPException(422, {
          message:
            "Verification record not found. Add the TXT record and try again after DNS propagates.",
        });
      const result = await c.var.db.batch([
        c.var.db
          .insert(domainClaim)
          .select(
            c.var.db
              .select({ name: domain.name, domainId: domain.id })
              .from(domain)
              .where(
                and(
                  eq(domain.id, row.id),
                  eq(domain.organizationId, row.organizationId),
                  externalAuthority(c, row, false),
                ),
              ),
          )
          .onConflictDoNothing(),
        c.var.db
          .update(domain)
          .set({ state: row.state === "active" ? "active" : "verified" })
          .where(and(eq(domain.id, row.id), externalAuthority(c, row, true)))
          .returning(),
      ]);
      const updated = result[1][0];
      if (!updated)
        throw new HTTPException(409, {
          message: "Domain ownership or administrator access changed. Refresh before trying again.",
        });
      await assertExternalAuthority(c, updated, true);
      return { domain: domainView(updated) };
    }
    const records = await provider(c.env).txt(`_senlo.${row.name}`);
    assertLiveService(c.env);
    if (!records.includes(`senlo-verification=${row.token}`))
      throw new HTTPException(422, {
        message:
          "Verification record not found. Add the TXT record and try again after DNS propagates.",
      });
    await c.var.db
      .insert(domainClaim)
      .values({ name: row.name, domainId: row.id })
      .onConflictDoNothing();
    const [claim] = await c.var.db.select().from(domainClaim).where(eq(domainClaim.name, row.name));
    if (claim?.domainId !== row.id)
      throw new HTTPException(409, {
        message: "This domain is already connected to another workspace.",
      });
    const [updated] = await c.var.db
      .update(domain)
      .set({ state: row.state === "active" ? "active" : "verified" })
      .where(eq(domain.id, row.id))
      .returning();
    return { domain: domainView(updated!) };
  });
  async function inspectExternal(c: Context<AppEnv>, id: string) {
    const row = await getOwnedDomain(c.var.db, c.var.membership.organizationId, id);
    if (isPlatformDomain(c.env, row.name))
      throw new HTTPException(409, { message: "This domain is managed by ReSynapse Mail." });
    const inspector = mailSetup({
      ...c.env,
      securityDispatch: () => assertExternalAuthority(c, row, true),
    });
    if (!inspector || !inspector.domains.includes(row.name))
      throw new HTTPException(503, {
        message: "External mail setup checks are not enabled for this domain.",
      });
    const [claim] = await c.var.db
      .select()
      .from(domainClaim)
      .where(and(eq(domainClaim.name, row.name), eq(domainClaim.domainId, row.id)));
    if (!claim || !["verified", "nameservers_pending", "active"].includes(row.state))
      throw new HTTPException(422, {
        message: "Verify domain ownership before checking external mail setup.",
      });
    await assertExternalAuthority(c, row, true);
    const evidence = await inspector.inspect(row.name, row.token);
    await assertExternalAuthority(c, row, true);
    return {
      row,
      inspector,
      inspection: {
        domainId: row.id,
        mode: "literal-only" as const,
        ownershipVerified: evidence.ownership,
        senderReady: evidence.sender,
        mxReady: evidence.mx,
        addresses: [...evidence.addresses].sort(),
        canAdopt:
          evidence.ownership && evidence.sender && evidence.mx && evidence.addresses.length > 0,
      },
    };
  }
  handle(app, cts.inspectMailSetup, ...admin, async (c, { params }) => {
    const result = await inspectExternal(c, params.id);
    return { inspection: result.inspection };
  });
  handle(app, cts.adoptMailSetup, ...admin, async (c, { params, body }) => {
    const { row, inspector, inspection } = await inspectExternal(c, params.id);
    if (!inspection.canAdopt)
      throw new HTTPException(409, {
        message: "External mail setup is incomplete. Check the missing items before adopting it.",
      });
    if (JSON.stringify([...body.addresses].sort()) !== JSON.stringify(inspection.addresses))
      throw new HTTPException(409, {
        message: "Routing changed. Check the setup again before using it.",
      });
    assertLiveService(c.env);
    await c.env.securityDispatch?.();
    assertLiveService(c.env);
    const actor = sessionUser(c).id;
    const [updated] = await c.var.db
      .update(domain)
      .set({ state: "active", zoneId: inspector.zoneId })
      .where(
        and(
          eq(domain.id, row.id),
          eq(domain.organizationId, c.var.membership.organizationId),
          eq(domain.name, row.name),
          eq(domain.token, row.token),
          eq(domain.state, row.state),
          externalAuthority(c, row, true),
          sql`EXISTS (SELECT 1 FROM domain_claim claim WHERE claim.domain_id = ${row.id} AND claim.name = ${row.name})`,
          sql`EXISTS (SELECT 1 FROM member m JOIN user u ON u.id = m.user_id
        WHERE m.organization_id = ${row.organizationId} AND m.user_id = ${actor} AND u.email_verified = 1
        AND (instr(',' || m.role || ',', ',owner,') > 0 OR instr(',' || m.role || ',', ',admin,') > 0))`,
        ),
      )
      .returning();
    if (!updated)
      throw new HTTPException(409, {
        message: "Domain ownership or administrator access changed. Refresh before trying again.",
      });
    await assertExternalAuthority(c, updated, true);
    return { domain: domainView(updated), inspection };
  });
  handle(app, cts.setupDomain, ...admin, async (c, { params }) => {
    const row = await getOwnedDomain(c.var.db, c.var.membership.organizationId, params.id);
    if (isPlatformDomain(c.env, row.name))
      throw new HTTPException(409, { message: "This domain is managed by ReSynapse Mail." });
    const [claim] = await c.var.db.select().from(domainClaim).where(eq(domainClaim.name, row.name));
    if (
      !["verified", "nameservers_pending", "active"].includes(row.state) ||
      claim?.domainId !== row.id
    )
      throw new HTTPException(422, {
        message: "Verify domain ownership first.",
      });
    const p = provider(c.env),
      zone = await p.zone(row.name);
    const ready = zone.active && (await p.setup(zone.id, row.name));
    assertLiveService(c.env);
    const [updated] = await c.var.db
      .update(domain)
      .set({
        zoneId: zone.id,
        nameservers: JSON.stringify(zone.nameservers),
        state: ready ? "active" : "nameservers_pending",
      })
      .where(eq(domain.id, row.id))
      .returning();
    return { domain: domainView(updated!) };
  });
  handle(app, cts.quoteDomain, ...admin, async (c, { body }) => ({
    quote: await provider(c.env).quote(body.name),
  }));
  handle(app, cts.domainCheckout, ...admin, async (c, { body }) => {
    if (isPlatformDomain(c.env, body.name))
      throw new HTTPException(409, { message: "This domain is managed by ReSynapse Mail." });
    if (!purchasable(c.env))
      throw new HTTPException(503, {
        message: "Domain purchases are not enabled in this environment.",
      });
    if (!sessionUser(c).emailVerified)
      throw new HTTPException(403, {
        message: "Verify your account email before buying a domain.",
      });
    if (!/\.(com|net|org|me|dev|app)$/.test(body.name))
      throw new HTTPException(422, {
        message:
          "Purchases currently support .com, .net, .org, .me, .dev and .app. Other extensions may need additional registry details.",
      });
    const quote = await provider(c.env).quote(body.name);
    assertLiveService(c.env);
    if (
      !quote.registrable ||
      quote.currency !== "usd" ||
      quote.registrationAmount !== body.registrationAmount ||
      quote.renewalAmount === null
    )
      throw new HTTPException(409, {
        message: "The price or availability changed. Check the domain again.",
      });
    const orgId = c.var.membership.organizationId;
    const [held] = await c.var.db
      .select({ organizationId: domain.organizationId })
      .from(domainClaim)
      .innerJoin(domain, eq(domain.id, domainClaim.domainId))
      .where(eq(domainClaim.name, body.name))
      .limit(1);
    if (held && held.organizationId !== orgId)
      throw new HTTPException(409, {
        message:
          "This domain is connected to another workspace. Contact support if you need to buy it.",
      });
    // Lapsed checkouts for this name, or of this workspace, release their reservations first.
    await expireDomainCheckouts(
      c.var.db,
      or(
        eq(domainOrder.organizationId, orgId),
        sql`${domainOrder.domainId} IN (SELECT id FROM mail_domain WHERE name = ${body.name})`,
      ),
    );
    assertLiveService(c.env);
    // Each workspace can have only one unpaid checkout for a domain.
    let [row] = await c.var.db
      .select()
      .from(domain)
      .where(
        and(eq(domain.organizationId, c.var.membership.organizationId), eq(domain.name, body.name)),
      )
      .limit(1);
    if (!row)
      [row] = await c.var.db
        .insert(domain)
        .values({
          id: crypto.randomUUID(),
          organizationId: c.var.membership.organizationId,
          name: body.name,
          token: crypto.randomUUID(),
          state: "purchase_pending",
          createdAt: new Date().toISOString(),
        })
        .returning();
    const [existing] = await c.var.db
      .select()
      .from(domainOrder)
      .where(
        and(
          eq(domainOrder.domainId, row!.id),
          or(
            eq(domainOrder.state, "awaiting_payment"),
            eq(domainOrder.state, "paid"),
            eq(domainOrder.state, "registering"),
            eq(domainOrder.state, "action_required"),
          ),
        ),
      )
      .limit(1);
    if (existing)
      throw new HTTPException(409, {
        message: "A purchase is already in progress for this domain.",
      });
    const contact = {
      email: body.registrant.email,
      phone: body.registrant.phone,
      postal_info: {
        name: body.registrant.name,
        address: {
          street: body.registrant.address,
          city: body.registrant.city,
          state: body.registrant.region,
          postal_code: body.registrant.postalCode,
          country_code: body.registrant.country,
        },
      },
    };
    const id = crypto.randomUUID(),
      now = Date.now(),
      open = new Date(now - DOMAIN_CHECKOUT_TTL_MS).toISOString(),
      day = new Date(now - 24 * 60 * 60 * 1000).toISOString();
    const openCheckouts = sql`(SELECT count(*) FROM domain_order o WHERE o.organization_id = ${orgId} AND o.state = 'awaiting_payment' AND o.created_at >= ${open})`,
      dailyCheckouts = sql`(SELECT count(*) FROM domain_order o WHERE o.organization_id = ${orgId} AND o.created_at >= ${day})`;
    // Workspace bounds are part of the reserving write, so parallel checkouts cannot exceed them.
    await c.var.db.run(sql`INSERT INTO domain_order
      (id,organization_id,domain_id,amount,renewal_amount,currency,state,registrant_contact,created_at)
      SELECT ${id},${orgId},${row!.id},${quote.registrationAmount!},${quote.renewalAmount},'usd','awaiting_payment',${JSON.stringify(contact)},${new Date(now).toISOString()}
      FROM organization WHERE id = ${orgId}
        AND ${openCheckouts} < ${DOMAIN_CHECKOUT_LIMITS.open}
        AND ${dailyCheckouts} < ${DOMAIN_CHECKOUT_LIMITS.daily}
      ON CONFLICT DO NOTHING`);
    const [reserved] = await c.var.db
      .select({ id: domainOrder.id })
      .from(domainOrder)
      .where(eq(domainOrder.id, id))
      .limit(1);
    if (!reserved) {
      const [usage] = await c.var.db
        .select({
          open: sql<number>`${openCheckouts}`,
          daily: sql<number>`${dailyCheckouts}`,
        })
        .from(sql`(SELECT 1)`);
      if ((usage?.open ?? 0) >= DOMAIN_CHECKOUT_LIMITS.open)
        throw new HTTPException(429, {
          message:
            "This workspace already has two unpaid domain checkouts. Finish one, or wait about an hour for it to expire.",
        });
      if ((usage?.daily ?? 0) >= DOMAIN_CHECKOUT_LIMITS.daily)
        throw new HTTPException(429, {
          message: "This workspace started five domain checkouts today. Try again tomorrow.",
        });
      throw new HTTPException(409, {
        message: "A purchase is already in progress for this domain.",
      });
    }
    const [lock] = await c.var.db
      .insert(domainPurchaseLock)
      .values({ name: body.name, orderId: id })
      .onConflictDoNothing()
      .returning();
    if (!lock) {
      await c.var.db
        .update(domainOrder)
        .set({ state: "checkout_failed", contact: "{}" })
        .where(eq(domainOrder.id, id));
      throw new HTTPException(409, {
        message: "A purchase for this domain is already in progress.",
      });
    }
    const productId = c.env.POLAR_DOMAIN_PRODUCT_ID!,
      origin = c.env.APP_URL || new URL(c.req.url).origin;
    try {
      assertLiveService(c.env);
      await c.env.securityDispatch?.();
      const checkout = await createCheckouts(
        createPolarCore({
          accessToken: c.env.POLAR_ACCESS_TOKEN!,
          environment: c.env.POLAR_SERVER === "production" ? "production" : "sandbox",
          timeout: 15,
        }),
      )({
        products: [productId],
        prices: {
          [productId]: [
            {
              amount_type: "fixed",
              price_amount: quote.registrationAmount!,
              price_currency: "usd",
            },
          ],
        },
        allow_discount_codes: false,
        allow_trial: false,
        customer_email: sessionUser(c).email,
        metadata: { domain_order_id: id },
        success_url: `${origin}/app?view=domains`,
        return_url: `${origin}/app?view=domains`,
      });
      assertLiveService(c.env);
      // Stored before the URL leaves: only a payment for this exact checkout can buy.
      const [stored] = await c.var.db
        .update(domainOrder)
        .set({ checkoutId: checkout.id })
        .where(and(eq(domainOrder.id, id), isNull(domainOrder.checkoutId)))
        .returning({ id: domainOrder.id });
      if (!stored) throw new Error("Checkout ID was not stored.");
      return { url: checkout.url, orderId: id };
    } catch {
      assertLiveService(c.env);
      c.var.event.set({ domainCheckoutUnconfirmed: true });
      throw new HTTPException(502, {
        message:
          "Checkout could not be confirmed. Refresh your orders or contact support before trying again.",
      });
    }
  });
  handle(app, cts.createMailbox, ...admin, async (c, { body }) => {
    const row = await getOwnedDomain(c.var.db, c.var.membership.organizationId, body.domainId);
    const [claim] = await c.var.db.select().from(domainClaim).where(eq(domainClaim.name, row.name));
    if (isPlatformDomain(c.env, row.name) || claim?.domainId !== row.id || row.state !== "active")
      throw new HTTPException(422, {
        message: "Finish the domain’s mail setup first.",
      });
    assertLiveService(c.env);
    if (await addressHeldByGrant(c, `${body.localPart}@${row.name}`))
      throw new HTTPException(409, {
        message: "This address is waiting on an invitation. Revoke it first to use it here.",
      });
    const [box] = await c.var.db
      .insert(mailbox)
      .values({
        id: crypto.randomUUID(),
        organizationId: row.organizationId,
        address: `${body.localPart}@${row.name}`,
        name: body.name,
      })
      .onConflictDoNothing()
      .returning();
    if (!box)
      throw new HTTPException(409, {
        message: "This mailbox address already exists.",
      });
    return { mailbox: box };
  });
  app.post("/api/webhooks/domain-payment", live, bodyLimit({ maxSize: 512 * 1024 }), async (c) => {
    if (!c.env.POLAR_DOMAIN_WEBHOOK_SECRET || !purchasable(c.env))
      return c.json({ error: "Domain purchases are not configured." }, 503);
    let event: Awaited<ReturnType<typeof webhooks.validateEvent>>;
    try {
      event = await webhooks.validateEvent(
        await c.req.text(),
        {
          "webhook-id": c.req.header("webhook-id") || "",
          "webhook-timestamp": c.req.header("webhook-timestamp") || "",
          "webhook-signature": c.req.header("webhook-signature") || "",
        },
        c.env.POLAR_DOMAIN_WEBHOOK_SECRET,
      );
    } catch (error) {
      if (error instanceof webhooks.PolarWebhookUnknownTypeError)
        // Signed but not modelled by this API version: acknowledge so Polar stops retrying.
        return c.json({ received: true }, 202);
      if (error instanceof webhooks.PolarWebhookVerificationError)
        return c.json({ error: "Invalid webhook." }, 403);
      return c.json({ error: "Invalid payload." }, 400);
    }
    assertLiveService(c.env);
    if (event.type !== "order.paid") return c.json({ received: true }, 202);
    // The SDK checks the signature and type only; read the payload defensively.
    const data = event.data,
      id = data?.metadata?.domain_order_id;
    if (typeof id !== "string") return c.json({ received: true }, 202);
    const [order] = await c.var.db
      .select()
      .from(domainOrder)
      .where(eq(domainOrder.id, id))
      .limit(1);
    if (
      !order ||
      !data.paid ||
      data.product_id !== c.env.POLAR_DOMAIN_PRODUCT_ID ||
      typeof data.currency !== "string" ||
      data.currency.toLowerCase() !== order.currency ||
      data.net_amount !== order.amount ||
      !data.checkout_id ||
      (order.checkoutId !== null && data.checkout_id !== order.checkoutId)
    )
      return c.json({ error: "Payment does not match order." }, 400);
    if (order.checkoutId === null) {
      // The checkout URL is returned only after its ID is stored, so a payment for an
      // order without one was never confirmed here. Metadata alone never buys a
      // domain: hold the payment for operator review instead of registering.
      await holdUnconfirmedDomainPayment(c.var.db, id, data.id, data.checkout_id);
      c.var.log.warn("domain.payment_unconfirmed_checkout", { orderId: id });
      return c.json({ received: true }, 202);
    }
    await c.var.db
      .update(domainOrder)
      .set({
        state: sql`CASE WHEN ${domainOrder.state}='expired' THEN 'refund_required' ELSE 'paid' END`,
        reviewReason: sql`CASE WHEN ${domainOrder.state}='expired' THEN 'late_payment' ELSE NULL END`,
        polarOrderId: data.id,
        checkoutId: data.checkout_id,
      })
      .where(
        and(eq(domainOrder.id, id), inArray(domainOrder.state, ["awaiting_payment", "expired"])),
      );
    await fulfillDomainOrder(c.var.db, c.env, provider(c.env), id);
    return c.json({ received: true }, 202);
  });
}
