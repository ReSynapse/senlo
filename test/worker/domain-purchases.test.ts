import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { domain, domainOrder } from "../../src/worker/db/schema/index.ts";
import { DOMAIN_UNVERIFIED_LIMIT, type DomainProvider } from "../../src/worker/domains.ts";
const secret = `whsec_${randomBytes(24).toString("base64")}`;
function signed(data: unknown, type = "order.paid") {
  const body = JSON.stringify({ type, timestamp: new Date().toISOString(), data }),
    id = crypto.randomUUID(),
    at = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(`${id}.${at}.${body}`)
    .digest("base64");
  return {
    method: "POST",
    body,
    headers: {
      "webhook-id": id,
      "webhook-timestamp": String(at),
      "webhook-signature": `v1,${signature}`,
    },
  };
}
function purchaseFixture() {
  const control = {
    registrable: true,
    amount: 1234,
    state: "pending",
    purchases: 0,
    register: async (): Promise<void> => {},
  };
  const provider: DomainProvider = {
    quote: async (name) => ({
      name,
      registrable: control.registrable,
      registrationAmount: control.amount,
      renewalAmount: 1456,
      currency: "usd",
      reason: null,
    }),
    txt: async () => [],
    zone: async () => ({ id: "zone", nameservers: [], active: true }),
    setup: async () => true,
    register: async () => {
      control.purchases++;
      await control.register();
    },
    registration: async () => control.state,
  };
  return { control, provider };
}
async function purchaseApp(provider: DomainProvider) {
  return createTestApp(
    {
      DOMAIN_PURCHASE_ENABLED: "true",
      POLAR_DOMAIN_PRODUCT_ID: "synthetic-domain-product",
      POLAR_ACCESS_TOKEN: "synthetic-not-live",
      POLAR_DOMAIN_WEBHOOK_SECRET: secret,
    },
    { domains: () => provider },
  );
}
type PurchaseApp = Awaited<ReturnType<typeof purchaseApp>>;
async function buyer(t: PurchaseApp, email: string) {
  const a = await t.signUp(email);
  return t.verifyEmail(email, a.cookie);
}

test("signed events of unknown types are acknowledged; bad signatures are refused", async (ctx) => {
  const { provider } = purchaseFixture();
  const t = await purchaseApp(provider);
  ctx.after(t.dispose);
  const future = await t.request(
    "/api/webhooks/domain-payment",
    signed({ id: "x" }, "synthetic.future_event"),
  );
  assert.equal(future.status, 202, await future.clone().text());
  const forged = signed({ id: "x" }, "synthetic.future_event");
  forged.headers["webhook-signature"] = "v1,AAAA";
  assert.equal((await t.request("/api/webhooks/domain-payment", forged)).status, 403);
  // A signed payment without an order reference changes nothing and does not crash.
  assert.equal((await t.request("/api/webhooks/domain-payment", signed({ id: 1 }))).status, 202);
  assert.equal((await createDb(t.env.DB).select().from(domainOrder)).length, 0);
});

test("a workspace can hold at most ten domains waiting for verification", async (ctx) => {
  const { provider } = purchaseFixture();
  const t = await purchaseApp(provider);
  ctx.after(t.dispose);
  const cookie = await buyer(t, "many-domains@example.test");
  const connect = (name: string) =>
    t.request("/api/domains", { cookie, method: "POST", body: JSON.stringify({ name }) });
  const results = await Promise.all(
    Array.from({ length: DOMAIN_UNVERIFIED_LIMIT + 2 }, (_, n) => connect(`pending-${n}.com`)),
  );
  const admitted = results.filter((r) => r.status === 201);
  assert.equal(admitted.length, DOMAIN_UNVERIFIED_LIMIT);
  const refused = results.filter((r) => r.status === 429);
  assert.equal(refused.length, 2);
  assert.match(await refused[0]!.text(), /waiting for verification/);
  // Parallel requests race, so take a name the cap actually admitted.
  const { domain: first } = (await admitted[0]!.json()) as { domain: { name: string } };
  // A duplicate still reads as a duplicate, and verified domains do not count.
  assert.equal((await connect(first.name)).status, 409);
  const db = createDb(t.env.DB);
  await db.update(domain).set({ state: "verified" }).where(eq(domain.name, first.name));
  assert.equal((await connect("another.com")).status, 201);
  assert.equal((await connect("one-more.com")).status, 429);
  assert.equal((await db.select().from(domain)).length, DOMAIN_UNVERIFIED_LIMIT + 1);
});
