import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { apiErrorSchema } from "../../src/core/api/endpoint.ts";
import { getBilling } from "../../src/core/contracts/billing.ts";
import { SERVICE_POLICY } from "../../src/core/contracts/service-policy.ts";
import { createTestApp } from "../support/app.ts";

const SECRET = `whsec_${randomBytes(24).toString("base64")}`;
const PRO_PRODUCT = "prod_pro_test";

/** Signs a payload the way Polar does (Standard Webhooks, HMAC-SHA256). */
function signed(payload: unknown, id = crypto.randomUUID(), at = Math.floor(Date.now() / 1000)) {
  const body = JSON.stringify(payload);
  const key = Buffer.from(SECRET.slice("whsec_".length), "base64");
  const signature = createHmac("sha256", key).update(`${id}.${at}.${body}`).digest("base64");
  return {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      "webhook-timestamp": String(at),
      "webhook-signature": `v1,${signature}`,
    },
  };
}

function stateChanged(organizationId: string, timestamp: string, subscribed: boolean) {
  return {
    type: "customer.state_changed",
    timestamp,
    data: {
      id: "cus_test",
      external_id: organizationId,
      active_subscriptions: subscribed
        ? [
            {
              id: "sub_test",
              status: "active",
              product_id: PRO_PRODUCT,
              current_period_end: "2026-11-06T00:00:00.000Z",
              cancel_at_period_end: false,
            },
          ]
        : [],
    },
  };
}

describe("billing", () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  let cookie: string;
  let organizationId: string;

  before(async () => {
    t = await createTestApp({
      POLAR_SERVER: "sandbox",
      POLAR_PRODUCTS: { pro: PRO_PRODUCT },
      POLAR_ACCESS_TOKEN: "polar_oat_test_not_used_offline",
      POLAR_WEBHOOK_SECRET: SECRET,
    });
    ({ cookie } = await t.signUp("payer@billing.test"));
    const org = await t.request("/api/auth/organization/get-full-organization", { cookie });
    organizationId = ((await org.json()) as { id: string }).id;
  });
  after(() => t.dispose());

  const billing = async () =>
    getBilling.response.parse(await (await t.request("/api/billing", { cookie })).json());

  test("starts on Free and reports workspace storage", async () => {
    const state = await billing();
    assert.equal(state.plan, "free");
    assert.equal(state.available, true);
    assert.equal(state.canManage, true);
    assert.equal(state.storage.usedBytes >= 0, true);
    assert.equal(state.storage.quotaBytes, SERVICE_POLICY.workspaceStorageBytes);
  });

  test("a verified state change upgrades the organization", async () => {
    const response = await t.request(
      "/api/webhooks/polar",
      signed(stateChanged(organizationId, new Date().toISOString(), true)),
    );
    assert.equal(response.status, 202);
    const state = await billing();
    assert.equal(state.plan, "pro");
    assert.equal(state.status, "active");
    assert.equal(state.renewsAt, "2026-11-06T00:00:00.000Z");
  });

  test("a redelivered event is acknowledged once and not reapplied", async () => {
    const id = crypto.randomUUID();
    const payload = stateChanged(organizationId, new Date().toISOString(), true);
    assert.equal((await t.request("/api/webhooks/polar", signed(payload, id))).status, 202);
    const again = await t.request("/api/webhooks/polar", signed(payload, id));
    assert.equal(again.status, 202);
    assert.deepEqual(await again.json(), { received: true, duplicate: true });
  });

  test("an older state delivered late does not undo a newer one", async () => {
    const stale = stateChanged(
      organizationId,
      new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      false,
    );
    assert.equal((await t.request("/api/webhooks/polar", signed(stale))).status, 202);
    assert.equal((await billing()).plan, "pro");
  });

  test("cancellation (no active subscription) returns the organization to Free", async () => {
    const ended = stateChanged(organizationId, new Date(Date.now() + 1000).toISOString(), false);
    assert.equal((await t.request("/api/webhooks/polar", signed(ended))).status, 202);
    assert.equal((await billing()).plan, "free");
  });

  test("forged, tampered or stale signatures are rejected without side effects", async () => {
    const upgrade = stateChanged(organizationId, new Date(Date.now() + 5000).toISOString(), true);
    const forged = signed(upgrade);
    forged.headers["webhook-signature"] = `v1,${Buffer.from("forged").toString("base64")}`;
    assert.equal((await t.request("/api/webhooks/polar", forged)).status, 403);

    const tampered = signed(upgrade);
    tampered.body = tampered.body.replace("active", "trialing");
    assert.equal((await t.request("/api/webhooks/polar", tampered)).status, 403);

    const old = signed(upgrade, crypto.randomUUID(), Math.floor(Date.now() / 1000) - 3600);
    assert.equal((await t.request("/api/webhooks/polar", old)).status, 403);

    assert.equal((await billing()).plan, "free");
  });

  test("a state for an unknown organization is acknowledged and logged, not applied", async () => {
    t.logs.length = 0;
    const response = await t.request(
      "/api/webhooks/polar",
      signed(stateChanged("not-an-org", new Date().toISOString(), true)),
    );
    assert.equal(response.status, 202);
    assert.ok(t.logs.some((record) => record.event === "billing.unknown_customer"));
  });
});

describe("billing when Polar is not configured", () => {
  test("the app works on Free and billing endpoints say so", async () => {
    const t = await createTestApp();
    try {
      const { cookie } = await t.signUp("nobilling@example.com");
      const state = getBilling.response.parse(
        await (await t.request("/api/billing", { cookie })).json(),
      );
      assert.equal(state.available, false);
      assert.equal(state.plan, "free");
      const checkout = await t.request("/api/billing/checkout", {
        method: "POST",
        cookie,
        body: JSON.stringify({ plan: "pro" }),
      });
      assert.equal(checkout.status, 503);
      assert.equal(apiErrorSchema.parse(await checkout.json()).error.code, "unavailable");
      assert.equal(
        (await t.request("/api/webhooks/polar", signed({ type: "customer.state_changed" }))).status,
        503,
      );
      // 503 here is an expected state, not an Issue.
      assert.ok(!t.logs.some((record) => record.level === "error"));
    } finally {
      await t.dispose();
    }
  });
});
