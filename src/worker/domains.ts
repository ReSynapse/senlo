import { HTTPException } from "hono/http-exception";
import { and, eq, inArray, isNull, or, lt, sql, type SQL } from "drizzle-orm";
import type { AppBindings } from "./env.ts";
import type { Database } from "./db/client.ts";
import { domain, domainOrder, domainClaim, domainPurchaseLock } from "./db/schema/index.ts";
import type { DomainQuote } from "../core/contracts/domains.ts";
import { OutboundError, loggableTarget, outboundReason } from "./outbound.ts";
import { isPlatformDomain } from "./public-mail.ts";
import { assertLiveService } from "./recovery-mode.ts";
export interface DomainProvider {
  quote(name: string): Promise<DomainQuote>;
  txt(name: string): Promise<string[]>;
  zone(name: string): Promise<{ id: string; nameservers: string[]; active: boolean }>;
  setup(zoneId: string, name: string): Promise<boolean>;
  register(name: string, contact: Record<string, unknown>): Promise<void>;
  registration(name: string): Promise<string>;
}
export type DomainFactory = (env: AppBindings) => DomainProvider | null;
/** Polar's checkout session lasts one hour; unpaid orders keep the global name for that
 * session plus webhook grace, then expire on reconcile or the next checkout for the name. */
export const DOMAIN_CHECKOUT_TTL_MS = 75 * 60 * 1000;
/** Per-workspace bounds on unpaid checkouts holding names and on checkouts started per day. */
export const DOMAIN_CHECKOUT_LIMITS = { open: 2, daily: 5 } as const;
/** Connected domains still waiting for their TXT record, per workspace. */
export const DOMAIN_UNVERIFIED_LIMIT = 10;
/** States that still own a purchase lock; every other state releases it. */
const LOCKING_STATES = ["awaiting_payment", "paid", "registering", "action_required"];
/** Cloudflare refused the request itself. Unlike timeouts, 5xx, 408 and 429, nothing happened. */
export class RegistrarRejection extends HTTPException {
  constructor(readonly providerStatus: number) {
    super(502, {
      message: `Cloudflare couldn’t complete this operation (HTTP ${providerStatus}). Try again later.`,
    });
  }
}
const definitiveRejection = (status: number) =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;
/** Recheck at invocation, including providers constructed before quarantine. */
export function guardDomainProvider(env: AppBindings, provider: DomainProvider): DomainProvider {
  assertLiveService(env);
  return {
    quote: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return provider.quote(...args);
    },
    txt: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return provider.txt(...args);
    },
    zone: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return provider.zone(...args);
    },
    setup: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return provider.setup(...args);
    },
    register: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return provider.register(...args);
    },
    registration: async (...args) => {
      assertLiveService(env);
      await env.securityDispatch?.();
      return provider.registration(...args);
    },
  };
}
export function registrarCents(value: string): number {
  if (!/^\d+(?:\.\d{1,2})?$/.test(value))
    throw new HTTPException(502, { message: "Cloudflare returned an unsupported price." });
  const [whole, fraction = ""] = value.split(".");
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(amount) || amount < 0)
    throw new HTTPException(502, { message: "Cloudflare returned an unsupported price." });
  return amount;
}
const CLOUDFLARE_ROUTE_MX = /^route\d+\.mx\.cloudflare\.net\.?$/i;
const DMARC_RECORD = /^"?v=DMARC1\b/i;
/** The zone lists host names without the trailing dot and long TXT values as several strings. */
function recordValue(type: string, content: string) {
  return type === "TXT"
    ? content.replace(/"\s*"/g, "").replace(/^"|"$/g, "")
    : content.replace(/\.$/, "").toLowerCase();
}
export const createDomainProvider: DomainFactory = (env) => {
  assertLiveService(env);
  if (!env.CF_ACCOUNT_ID || !env.CF_REGISTRAR_TOKEN) return null;
  async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    assertLiveService(env);
    const options: RequestInit = {
      method,
      headers: {
        Authorization: `Bearer ${env.CF_REGISTRAR_TOKEN}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(15000),
    };
    if (method !== "GET" && method !== "HEAD" && body !== undefined)
      options.body = JSON.stringify(body);
    await env.securityDispatch?.();
    const endpoint = `https://api.cloudflare.com/client/v4${path}`;
    let r: Response;
    try {
      r = await fetch(endpoint, options);
    } catch (error) {
      throw new OutboundError(
        "domains.cloudflare",
        loggableTarget(endpoint),
        outboundReason(error),
        { cause: error },
      );
    }
    const payload = (await r.json().catch(() => null)) as { success: boolean; result: T } | null;
    if (!r.ok && definitiveRejection(r.status)) throw new RegistrarRejection(r.status);
    if (!r.ok || !payload?.success)
      throw new HTTPException(502, {
        message: `Cloudflare couldn’t complete this operation (HTTP ${r.status}). Try again later.`,
      });
    return payload.result;
  }
  const account = `/accounts/${env.CF_ACCOUNT_ID}`;
  const registrar = env.APP_ENV === "production" ? "registrar" : "registrar-sandbox";
  return guardDomainProvider(env, {
    async quote(name) {
      const r = await call<{
        domains: {
          name: string;
          registrable: boolean;
          reason?: string;
          pricing?: {
            currency: string;
            registration_cost: string;
            renewal_cost: string;
          };
        }[];
      }>(`${account}/${registrar}/domain-check`, "POST", { domains: [name] });
      const q = r.domains.find((d) => d.name === name);
      if (!q)
        throw new HTTPException(422, {
          message: "Cloudflare couldn’t quote this domain.",
        });
      return {
        name,
        registrable: q.registrable,
        reason: q.reason || null,
        registrationAmount: q.pricing ? registrarCents(q.pricing.registration_cost) : null,
        renewalAmount: q.pricing ? registrarCents(q.pricing.renewal_cost) : null,
        currency: q.pricing?.currency.toLowerCase() || "usd",
      };
    },
    async txt(name) {
      assertLiveService(env);
      await env.securityDispatch?.();
      const endpoint = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`;
      let r: Response;
      try {
        r = await fetch(endpoint, {
          headers: { Accept: "application/dns-json" },
          signal: AbortSignal.timeout(10000),
        });
      } catch (error) {
        throw new OutboundError("domains.dns", loggableTarget(endpoint), outboundReason(error), {
          cause: error,
        });
      }
      if (!r.ok)
        throw new HTTPException(502, {
          message: "DNS verification is temporarily unavailable.",
        });
      const data = (await r.json()) as {
        Answer?: { type: number; data: string }[];
      };
      return (data.Answer || [])
        .filter((a) => a.type === 16)
        .map((a) => a.data.replace(/"\s*"/g, "").replace(/^"|"$/g, ""));
    },
    async zone(name) {
      const rows = await call<{ id: string; name_servers: string[]; status: string }[]>(
        `/zones?name=${encodeURIComponent(name)}&account.id=${env.CF_ACCOUNT_ID}`,
      );
      const z =
        rows[0] ||
        (await call<{ id: string; name_servers: string[]; status: string }>("/zones", "POST", {
          name,
          account: { id: env.CF_ACCOUNT_ID },
          type: "full",
        }));
      return {
        id: z.id,
        nameservers: z.name_servers,
        active: z.status === "active",
      };
    },
    async setup(zoneId, name) {
      const z = await call<{ status: string }>(`/zones/${zoneId}`);
      if (z.status !== "active") return false;
      const workerName = `${env.PRODUCT_NAME}-${env.APP_ENV}`;
      const checkCatchAll = async () => {
        const rule = await call<{
          enabled: boolean;
          actions: { type: string; value?: string[] }[];
        }>(`/zones/${zoneId}/email/routing/rules/catch_all`);
        if (
          rule.enabled &&
          !(
            rule.actions.length === 1 &&
            rule.actions[0]!.type === "worker" &&
            rule.actions[0]!.value?.length === 1 &&
            rule.actions[0]!.value[0] === workerName
          )
        )
          throw new HTTPException(409, {
            message:
              "This domain already has a catch-all email rule. Review it in Cloudflare before switching to ReSynapse Mail.",
          });
      };
      // Refuse a known conflict before the first DNS write, and recheck before
      // replacing the rule. Cloudflare offers no cross-operation transaction.
      await checkCatchAll();
      type DNS = {
        type: string;
        name: string;
        content: string;
        ttl?: number;
        priority?: number;
      };
      const records = () => call<DNS[]>(`/zones/${zoneId}/dns_records?per_page=5000`);
      // Enabling routing adds and locks Cloudflare's MX records. A domain whose mail still
      // arrives at another provider keeps its MX: moving delivery is a separate reviewed
      // step, taken once the mailboxes that will receive it exist.
      const mailElsewhere = (await records()).some(
        (r) => r.type === "MX" && r.name === name && !CLOUDFLARE_ROUTE_MX.test(r.content),
      );
      if (!mailElsewhere) await call(`/zones/${zoneId}/email/routing/dns`, "POST", {});
      type Sender = { tag: string; name: string; enabled: boolean };
      const senders = await call<Sender[]>(`/zones/${zoneId}/email/sending/subdomains`);
      const sender =
        senders.find((s) => s.name === name) ||
        (await call<Sender>(`/zones/${zoneId}/email/sending/subdomains`, "POST", { name }));
      const expected = await call<DNS[]>(
        `/zones/${zoneId}/email/sending/subdomains/${sender.tag}/dns`,
      );
      const actual = await records();
      const nameOf = (record: DNS) => (record.name === "@" ? name : record.name);
      for (const record of expected) {
        const recordName = nameOf(record);
        const same = actual.filter((r) => r.type === record.type && r.name === recordName);
        const wanted = recordValue(record.type, record.content);
        if (same.some((r) => recordValue(r.type, r.content) === wanted)) continue;
        // A published DMARC policy is the owner's choice; any valid one serves sending.
        if (recordName.startsWith("_dmarc.") && same.some((r) => DMARC_RECORD.test(r.content)))
          continue;
        // Records this setup expects under the same name (the other MX hosts) are not
        // conflicts, so an interrupted setup can add the rest.
        const expectedHere = expected
          .filter((e) => e.type === record.type && nameOf(e) === recordName)
          .map((e) => recordValue(e.type, e.content));
        if (same.some((r) => !expectedHere.includes(recordValue(r.type, r.content))))
          throw new HTTPException(409, {
            message:
              "An existing DNS record conflicts with email setup. Resolve it in Cloudflare before retrying.",
          });
        await call(`/zones/${zoneId}/dns_records`, "POST", {
          ...record,
          name: recordName,
        });
      }
      await checkCatchAll();
      await call(`/zones/${zoneId}/email/routing/rules/catch_all`, "PUT", {
        name: `ReSynapse Mail ${name}`,
        enabled: true,
        matchers: [{ type: "all" }],
        actions: [{ type: "worker", value: [workerName] }],
      });
      const live = await call<Sender>(`/zones/${zoneId}/email/sending/subdomains/${sender.tag}`);
      return live.enabled;
    },
    async register(name, contact) {
      await call(`${account}/${registrar}/registrations`, "POST", {
        domain_name: name,
        years: 1,
        auto_renew: false,
        privacy_mode: "redaction",
        contacts: { registrant: contact },
      });
    },
    async registration(name) {
      const r = await call<{ state: string }>(
        `${account}/${registrar}/registrations/${encodeURIComponent(name)}/registration-status`,
      );
      return r.state;
    },
  });
};
export function domainView(row: typeof domain.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    state: row.state,
    verificationName: `_senlo.${row.name}`,
    verificationValue: `senlo-verification=${row.token}`,
    nameservers: JSON.parse(row.nameservers) as string[],
    createdAt: row.createdAt,
  };
}
export async function getOwnedDomain(db: Database, orgId: string, id: string) {
  const [row] = await db
    .select()
    .from(domain)
    .where(and(eq(domain.id, id), eq(domain.organizationId, orgId)))
    .limit(1);
  if (!row) throw new HTTPException(404, { message: "Domain not found." });
  return row;
}
/** Deletes the order's lock once the order no longer holds it, in the caller's batch. */
function releaseLock(db: Database, orderId: string) {
  return db
    .delete(domainPurchaseLock)
    .where(
      and(
        eq(domainPurchaseLock.orderId, orderId),
        sql`NOT EXISTS (SELECT 1 FROM domain_order o WHERE o.id = ${orderId} AND o.state IN ${LOCKING_STATES})`,
      ),
    );
}
/** Terminal operator review: clears registrant data and releases the name, which this order
 * does not own (or, for a claim conflict, cannot attach to the buying workspace). */
async function requireRefund(
  db: Database,
  orderId: string,
  reason: string,
  from: readonly string[],
) {
  await db.batch([
    db
      .update(domainOrder)
      .set({ state: "refund_required", contact: "{}", reviewReason: reason })
      .where(and(eq(domainOrder.id, orderId), inArray(domainOrder.state, [...from]))),
    releaseLock(db, orderId),
  ]);
}
/** A signed payment for an order whose checkout ID was never stored: keep Polar's
 * order and checkout IDs for the refund, clear contact data and release the name. */
export async function holdUnconfirmedDomainPayment(
  db: Database,
  orderId: string,
  polarOrderId: string,
  checkoutId: string,
) {
  await db.batch([
    db
      .update(domainOrder)
      .set({
        state: "refund_required",
        contact: "{}",
        reviewReason: "unconfirmed_checkout",
        polarOrderId,
        checkoutId,
      })
      .where(
        and(
          eq(domainOrder.id, orderId),
          isNull(domainOrder.checkoutId),
          inArray(domainOrder.state, ["awaiting_payment", "expired"]),
        ),
      ),
    releaseLock(db, orderId),
  ]);
}
/** Payment redirects never call this. Only a verified paid order may advance. */
export async function fulfillDomainOrder(
  db: Database,
  env: AppBindings,
  rawProvider: DomainProvider,
  orderId: string,
) {
  assertLiveService(env);
  const provider = guardDomainProvider(env, rawProvider);
  const [order] = await db.select().from(domainOrder).where(eq(domainOrder.id, orderId)).limit(1);
  assertLiveService(env);
  if (!order) return;
  const row = await getOwnedDomain(db, order.organizationId, order.domainId);
  if (isPlatformDomain(env, row.name))
    throw new Error("Platform domains cannot be purchased by a workspace.");
  if (order.state === "paid") {
    const quote = await provider.quote(row.name);
    assertLiveService(env);
    if (
      !quote.registrable ||
      quote.currency !== order.currency ||
      quote.registrationAmount === null ||
      quote.registrationAmount > order.amount
    )
      return requireRefund(db, orderId, "quote_changed", ["paid"]);
    const [lock] = await db
      .select()
      .from(domainPurchaseLock)
      .where(eq(domainPurchaseLock.name, row.name));
    if (lock?.orderId !== orderId) return requireRefund(db, orderId, "reservation_lost", ["paid"]);
    const [claimed] = await db
      .update(domainOrder)
      .set({ state: "registering" })
      .where(
        and(
          eq(domainOrder.id, orderId),
          eq(domainOrder.state, "paid"),
          sql`EXISTS (SELECT 1 FROM domain_purchase_lock l WHERE l.name = ${row.name} AND l.order_id = ${orderId})`,
        ),
      )
      .returning();
    if (!claimed) return;
    // Ambiguous network failures remain registering. Reconciliation reads status; it never blindly buys again.
    // A definitive 4xx means Cloudflare refused the purchase: nothing was bought.
    try {
      await provider.register(row.name, JSON.parse(order.contact));
    } catch (error) {
      if (!(error instanceof RegistrarRejection)) throw error;
      assertLiveService(env);
      return requireRefund(db, orderId, `registrar_rejected_${error.providerStatus}`, [
        "registering",
      ]);
    }
  }
  if (
    order.state === "paid" ||
    order.state === "registering" ||
    order.state === "action_required"
  ) {
    const state = await provider.registration(row.name);
    assertLiveService(env);
    const open = ["paid", "registering", "action_required"] as const;
    if (state === "succeeded") {
      await db
        .insert(domainClaim)
        .values({ name: row.name, domainId: row.id })
        .onConflictDoNothing();
      assertLiveService(env);
      const [claim] = await db.select().from(domainClaim).where(eq(domainClaim.name, row.name));
      assertLiveService(env);
      // Another workspace attached this name first. Ownership transfer is an operator
      // decision; the order leaves reconciliation instead of failing every run.
      if (claim?.domainId !== row.id) return requireRefund(db, orderId, "claim_conflict", open);
      await db.batch([
        db.update(domain).set({ state: "verified" }).where(eq(domain.id, row.id)),
        db
          .update(domainOrder)
          .set({ state: "registered", contact: "{}" })
          .where(eq(domainOrder.id, orderId)),
        // The domain claim now governs the name.
        releaseLock(db, orderId),
      ]);
    } else if (state === "action_required") {
      await db
        .update(domainOrder)
        .set({ state: "action_required" })
        .where(eq(domainOrder.id, orderId));
    } else if (state === "failed") await requireRefund(db, orderId, "registrar_failed", open);
  }
}

/** Expires unpaid checkouts past their session and releases locks no order still holds. */
export async function expireDomainCheckouts(db: Database, scope?: SQL) {
  const cutoff = new Date(Date.now() - DOMAIN_CHECKOUT_TTL_MS).toISOString();
  const stale = await db
    .select({ id: domainOrder.id })
    .from(domainOrder)
    .where(and(eq(domainOrder.state, "awaiting_payment"), lt(domainOrder.createdAt, cutoff), scope))
    .limit(100);
  for (const order of stale)
    await db.batch([
      db
        .update(domainOrder)
        .set({ state: "expired", contact: "{}" })
        .where(and(eq(domainOrder.id, order.id), eq(domainOrder.state, "awaiting_payment"))),
      releaseLock(db, order.id),
    ]);
  await db
    .delete(domainPurchaseLock)
    .where(
      sql`NOT EXISTS (SELECT 1 FROM domain_order o WHERE o.id = ${domainPurchaseLock.orderId} AND o.state IN ${LOCKING_STATES})`,
    );
}

export async function reconcileDomains(db: Database, env: AppBindings) {
  assertLiveService(env);
  const provider = createDomainProvider(env);
  if (!provider || env.DOMAIN_PURCHASE_ENABLED !== "true") return;
  const orders = await db
    .select({ id: domainOrder.id })
    .from(domainOrder)
    .where(
      or(
        eq(domainOrder.state, "paid"),
        eq(domainOrder.state, "registering"),
        eq(domainOrder.state, "action_required"),
      ),
    )
    .limit(20);
  let failed = false;
  for (const order of orders) {
    try {
      await fulfillDomainOrder(db, env, provider, order.id);
    } catch {
      failed = true;
    }
  }
  assertLiveService(env);
  await expireDomainCheckouts(db);
  if (failed) throw new Error("Some domain registrations need review.");
}
