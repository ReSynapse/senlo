import assert from "node:assert/strict";
import { test } from "node:test";
import { createApiClient } from "../../src/core/api/client.ts";
import type { PushSubscriptionInput } from "../../src/core/contracts/push.ts";
import {
  PushNotificationsModel,
  type PushDevice,
  type PushPermission,
  type PushSupport,
} from "../../src/core/models/push-notifications.ts";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const KEY = "server-public-key";
const browser: PushSubscriptionInput = {
  endpoint: "https://fcm.googleapis.com/push/this-browser",
  p256dh: `B${"a".repeat(86)}`,
  auth: "b".repeat(22),
};

/** A browser and a server in memory. The server keeps subscriptions by endpoint. */
function world(
  options: {
    available?: boolean;
    support?: PushSupport;
    permission?: PushPermission;
    /** What the permission prompt answers. */
    answer?: PushPermission;
    subscribed?: boolean;
    stored?: boolean;
    failSave?: number;
    failDelete?: number;
    failSubscribe?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const state = {
    permission: options.permission ?? "default",
    current: options.subscribed ? browser : null,
    stored: options.stored ? new Map([[browser.endpoint, "subscription-1"]]) : new Map(),
    available: options.available ?? true,
  };
  const record = (id: string) => ({ id, createdAt: 1, lastSuccessAt: null });
  const device: PushDevice = {
    support: () => options.support ?? "supported",
    permission: () => state.permission,
    async current(publicKey) {
      calls.push(`device.current:${publicKey}`);
      return state.current;
    },
    async subscribe(publicKey) {
      calls.push(`device.subscribe:${publicKey}`);
      state.permission = options.answer ?? "granted";
      if (state.permission !== "granted") return null;
      if (options.failSubscribe) throw new Error("Registration failed - push service error");
      state.current = browser;
      return browser;
    },
    async unsubscribe() {
      calls.push("device.unsubscribe");
      state.current = null;
    },
  };
  const api = createApiClient({
    baseUrl: "https://app.test",
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname,
        method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      if (path === "/api/push")
        return json({ available: state.available, publicKey: state.available ? KEY : null });
      if (path === "/api/push/subscription/lookup") {
        const id = state.stored.get(JSON.parse(String(init?.body)).endpoint);
        return json({ subscription: id ? record(id) : null });
      }
      if (path === "/api/push/subscription" && method === "PUT") {
        if (options.failSave)
          return json(
            {
              error: {
                code: "unprocessable",
                message: "This browser's notification service is not supported.",
              },
            },
            options.failSave,
          );
        state.stored.set(JSON.parse(String(init?.body)).endpoint, "subscription-1");
        return json({ subscription: record("subscription-1") });
      }
      if (path.startsWith("/api/push/subscription/") && method === "DELETE") {
        if (options.failDelete)
          return json({ error: { code: "not_found", message: "Not found." } }, options.failDelete);
        state.stored.clear();
        return json({ deleted: true });
      }
      return json({ error: { code: "not_found", message: "Not found." } }, 404);
    },
  });
  return { model: new PushNotificationsModel(api, device), calls, state };
}

test("nothing shows until loaded, or where notifications are not offered", async () => {
  const closed = world({ available: false });
  assert.equal(closed.model.state.peek(), "hidden");
  await closed.model.load();
  assert.equal(closed.model.state.peek(), "hidden");
  // A closed environment never touches the browser's push APIs.
  assert.deepEqual(closed.calls, ["GET /api/push"]);
  assert.equal(await closed.model.turnOn(), false);
  assert.deepEqual(closed.calls, ["GET /api/push"]);
});

test("the state explains unsupported browsers, iPhone tabs and blocked permission", async () => {
  const unsupported = world({ support: "unsupported" });
  await unsupported.model.load();
  assert.equal(unsupported.model.state.peek(), "unsupported");
  const tab = world({ support: "needs-install" });
  await tab.model.load();
  assert.equal(tab.model.state.peek(), "needs-install");
  assert.equal(await tab.model.turnOn(), false);
  const blocked = world({ permission: "denied" });
  await blocked.model.load();
  assert.equal(blocked.model.state.peek(), "denied");
  assert.equal(await blocked.model.turnOn(), false);
  for (const each of [unsupported, tab, blocked])
    assert.deepEqual(each.calls, ["GET /api/push"], "no prompt and no subscription");
});

test("turning on asks permission, subscribes with the server key and stores it; turning off removes both", async () => {
  const w = world();
  await w.model.load();
  assert.equal(w.model.state.peek(), "off");
  // Permission was never granted, so the browser's subscription is not even read.
  assert.deepEqual(w.calls, ["GET /api/push"]);
  assert.equal(await w.model.turnOn(), true);
  assert.equal(w.model.state.peek(), "on");
  assert.deepEqual(w.calls.slice(1), [`device.subscribe:${KEY}`, "PUT /api/push/subscription"]);

  assert.equal(await w.model.turnOff(), true);
  assert.equal(w.model.state.peek(), "off");
  // The server stops before the browser, so a failed unsubscribe hears nothing more.
  assert.deepEqual(w.calls.slice(3), [
    "DELETE /api/push/subscription/subscription-1",
    "device.unsubscribe",
  ]);
  assert.equal(w.state.stored.size, 0);
  assert.equal(w.state.current, null);
});

test("on means this account holds this browser's subscription", async () => {
  const mine = world({ permission: "granted", subscribed: true, stored: true });
  await mine.model.load();
  assert.equal(mine.model.state.peek(), "on");
  assert.deepEqual(mine.calls, [
    "GET /api/push",
    `device.current:${KEY}`,
    "POST /api/push/subscription/lookup",
  ]);
  // The browser is subscribed, but for another account: this one reads off.
  const theirs = world({ permission: "granted", subscribed: true });
  await theirs.model.load();
  assert.equal(theirs.model.state.peek(), "off");
  assert.equal(await theirs.model.turnOn(), true);
  assert.equal(theirs.model.state.peek(), "on");
  // Another account signing in forgets what was read.
  theirs.model.reset();
  assert.equal(theirs.model.state.peek(), "hidden");
});

test("a refused prompt, a failed subscription and a refused save leave it off with a reason", async () => {
  const refused = world({ answer: "denied" });
  await refused.model.load();
  assert.equal(await refused.model.turnOn(), false);
  assert.equal(refused.model.state.peek(), "denied");
  assert.equal(refused.model.error.peek(), null);
  assert.equal(refused.calls.includes("PUT /api/push/subscription"), false);

  const dismissed = world({ answer: "default" });
  await dismissed.model.load();
  assert.equal(await dismissed.model.turnOn(), false);
  assert.equal(dismissed.model.state.peek(), "off");

  const broken = world({ failSubscribe: true });
  await broken.model.load();
  assert.equal(await broken.model.turnOn(), false);
  assert.equal(broken.model.state.peek(), "off");
  assert.equal(broken.model.error.peek(), "Could not turn on notifications in this browser.");

  const rejected = world({ failSave: 422 });
  await rejected.model.load();
  assert.equal(await rejected.model.turnOn(), false);
  assert.equal(rejected.model.state.peek(), "off");
  assert.equal(
    rejected.model.error.peek(),
    "This browser's notification service is not supported.",
  );
  // The server did not keep it, so the browser does not either.
  assert.equal(rejected.calls.at(-1), "device.unsubscribe");
  assert.equal(rejected.state.current, null);
});

test("turning off tolerates a record that is already gone, and keeps it on when the server fails", async () => {
  const gone = world({ permission: "granted", subscribed: true, stored: true, failDelete: 404 });
  await gone.model.load();
  assert.equal(await gone.model.turnOff(), true);
  assert.equal(gone.model.state.peek(), "off");
  assert.equal(gone.state.current, null);

  const failing = world({ permission: "granted", subscribed: true, stored: true, failDelete: 503 });
  await failing.model.load();
  assert.equal(await failing.model.turnOff(), false);
  assert.equal(failing.model.state.peek(), "on");
  assert.ok(failing.model.error.peek());
  assert.equal(failing.calls.includes("device.unsubscribe"), false);
});
