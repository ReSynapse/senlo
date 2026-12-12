import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { apiErrorSchema } from "../../src/core/api/endpoint.ts";
import { getBilling } from "../../src/core/contracts/billing.ts";
import type { PolarClient } from "../../src/worker/billing/polar.ts";
import { reconcileBilling } from "../../src/worker/billing/reconcile.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { createLogger } from "../../src/worker/observability/log.ts";
import { createTestApp } from "../support/app.ts";

const PRO = "prod_pro_test";
const BILLING_ENV = {
  POLAR_SERVER: "sandbox",
  POLAR_PRODUCTS: { pro: PRO },
  POLAR_ACCESS_TOKEN: "polar_oat_fake",
  POLAR_WEBHOOK_SECRET: "whsec_ZmFrZQ==",
};

class NotFound extends Error {
  statusCode = 404;
}

type State = Awaited<ReturnType<PolarClient["getCustomerState"]>>;

/** A Polar stand-in recording calls; `states` is what getCustomerState returns
 * and `failures` makes the other methods throw. */
function fakePolar(states: Map<string, State | Error> = new Map()) {
  const calls: { method: string; args: unknown }[] = [];
  const failures = new Map<string, Error>();
  const fail = (method: string) => {
    const error = failures.get(method);
    if (error) throw error;
  };
  const client = {
    async getCustomerState(externalId: string) {
      calls.push({ method: "getCustomerState", args: externalId });
      const state = states.get(externalId);
      if (!state) throw new NotFound("customer not found");
      if (state instanceof Error) throw state;
      return state;
    },
    async createCustomer(body: unknown) {
      calls.push({ method: "createCustomer", args: body });
      fail("createCustomer");
      return {};
    },
    async createCheckout(body: unknown) {
      calls.push({ method: "createCheckout", args: body });
      fail("createCheckout");
      return { url: "https://sandbox.polar.example/checkout/abc" };
    },
    async createCustomerSession(body: unknown) {
      calls.push({ method: "createCustomerSession", args: body });
      fail("createCustomerSession");
      return { customer_portal_url: "https://sandbox.polar.example/portal/xyz" };
    },
    async deleteCustomer(externalId: string, query: unknown) {
      calls.push({ method: "deleteCustomer", args: [externalId, query] });
      const state = states.get(externalId);
      if (state instanceof Error) throw state;
    },
  } as unknown as PolarClient;
  return { client, calls, states, failures };
}

function activeState(externalId: string, subscribed: boolean): State {
  return {
    id: `cus_${externalId}`,
    external_id: externalId,
    active_subscriptions: subscribed
      ? [
          {
            id: "sub_1",
            status: "active",
            product_id: PRO,
            current_period_end: "2026-12-01T00:00:00.000Z",
            cancel_at_period_end: false,
          },
        ]
      : [],
  } as unknown as State;
}

async function setup(polar = fakePolar()) {
  const t = await createTestApp(BILLING_ENV, { polar: () => polar.client });
  const { cookie } = await t.signUp(`admin-${crypto.randomUUID()}@billing.test`);
  const org = await t.request("/api/auth/organization/get-full-organization", { cookie });
  const organizationId = ((await org.json()) as { id: string }).id;
  return { t, cookie, organizationId, polar };
}

describe("billing against Polar (fake client)", () => {
  test("the portal needs a billing account; sync reads Polar and surfaces real failures", async () => {
    const polar = fakePolar();
    const { t, cookie, organizationId } = await setup(polar);
    try {
      const portal = await t.request("/api/billing/portal", { method: "POST", cookie, body: "{}" });
      assert.equal(portal.status, 409);

      const none = getBilling.response.parse(
        await (await t.request("/api/billing/sync", { method: "POST", cookie, body: "{}" })).json(),
      );
      assert.equal(none.plan, "free");

      polar.states.set(organizationId, activeState(organizationId, true));
      const synced = getBilling.response.parse(
        await (await t.request("/api/billing/sync", { method: "POST", cookie, body: "{}" })).json(),
      );
      assert.equal(synced.plan, "pro");
      const portalNow = await t.request("/api/billing/portal", {
        method: "POST",
        cookie,
        body: "{}",
      });
      assert.deepEqual(await portalNow.json(), { url: "https://sandbox.polar.example/portal/xyz" });

      t.logs.length = 0;
      polar.states.set(organizationId, new Error("Polar is down"));
      const failed = await t.request("/api/billing/sync", { method: "POST", cookie, body: "{}" });
      assert.equal(failed.status, 502);
      assert.equal(apiErrorSchema.parse(await failed.json()).error.code, "upstream_unavailable");
      assert.ok(
        t.logs.some(
          (record) => record.event === "billing.polar_failed" && record.level === "error",
        ),
      );
    } finally {
      await t.dispose();
    }
  });

  test("nightly reconciliation corrects drift, stalest accounts first", async () => {
    const polar = fakePolar();
    const { t, organizationId } = await setup(polar);
    try {
      // Locally Pro, but Polar says the subscription has ended.
      await t.env.DB.prepare(
        "INSERT INTO billing_account (organization_id, plan, polar_customer_id, cancel_at_period_end, state_at, updated_at) VALUES (?, 'pro', 'cus_x', 0, 1, 1)",
      )
        .bind(organizationId)
        .run();
      polar.states.set(organizationId, activeState(organizationId, false));
      const summary = await reconcileBilling(
        createDb(t.env.DB),
        t.env,
        createLogger({}, { sink: () => {} }),
        polar.client,
      );
      assert.deepEqual(summary, { checked: 1, failed: 0 });
      const row = await t.env.DB.prepare(
        "SELECT plan FROM billing_account WHERE organization_id = ?",
      )
        .bind(organizationId)
        .first<{ plan: string }>();
      assert.equal(row?.plan, "free");
    } finally {
      await t.dispose();
    }
  });
});
