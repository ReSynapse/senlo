import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { ApiError, createApiClient } from "../../src/core/api/client.ts";
import { DomainsModel } from "../../src/core/models/domains.ts";
import type { Domain } from "../../src/core/contracts/domains.ts";

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}
function domain(id: string): Domain {
  return {
    id,
    name: `${id}.example.test`,
    state: "pending",
    verificationName: `_senlo.${id}.example.test`,
    verificationValue: id,
    nameservers: [],
    createdAt: "2026-10-10T00:00:00Z",
  };
}
const list = (id: string) => ({
  domains: [domain(id)],
  registrarAvailable: true,
  purchaseAvailable: true,
  defaultDomain: "senlo.me",
});
const purchase = {
  name: "new.example.test",
  registrationAmount: 1500,
  registrant: {
    name: "Local Example",
    email: "registrant@example.test",
    phone: "+32.123456789",
    address: "Example street 1",
    city: "Brussels",
    region: "",
    postalCode: "1000",
    country: "BE",
  },
  acceptTerms: true as const,
};

test("domain reads clear capability and private data across workspace changes and disposal", async () => {
  const scope = signal<string | null>("one"),
    old = deferred<Response>();
  const signals: AbortSignal[] = [];
  const api = createApiClient({
    baseUrl: "",
    fetch: async (url, init) => {
      signals.push(init!.signal as AbortSignal);
      if (String(url) === "/api/domain-orders") return json({ orders: [] });
      return scope.peek() === "one" ? old.promise : json(list("two"));
    },
  });
  const model = new DomainsModel(api, scope);
  assert.equal(model.status.peek(), "loading");
  await tick();
  scope.value = "two";
  await tick();
  assert.deepEqual(
    model.domains.peek().map((row) => row.id),
    ["two"],
  );
  assert.equal(signals[0]?.aborted, true);
  old.resolve(json(list("one")));
  await tick();
  assert.deepEqual(
    model.domains.peek().map((row) => row.id),
    ["two"],
  );
  scope.value = null;
  assert.equal(model.registrarAvailable.peek(), false);
  assert.equal(model.purchaseAvailable.peek(), false);
  assert.deepEqual(model.domains.peek(), []);
  assert.deepEqual(model.orders.peek(), []);
  assert.equal(await model.connect("should-not-dispatch.test"), false);
  model[Symbol.dispose]();
});

test("domain writes, quotes and checkout URLs cannot escape a replaced account/workspace", async () => {
  for (const operation of [
    "connect",
    "verify",
    "setup",
    "search",
    "checkout",
    "mailbox",
  ] as const) {
    const scope = signal<string | null>("account-a:one"),
      pending = deferred<Response>();
    let writeSignal: AbortSignal | undefined;
    const api = createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "GET")
          return String(url) === "/api/domain-orders"
            ? json({ orders: [] })
            : json(list(scope.peek() === "account-a:one" ? "one" : "two"));
        writeSignal = init?.signal as AbortSignal;
        return pending.promise;
      },
    });
    const model = new DomainsModel(api, scope);
    await tick();
    const submitted =
      operation === "checkout"
        ? model.checkout(purchase)
        : operation === "search"
          ? model.search("new.example.test")
          : operation === "mailbox"
            ? model.mailbox("one", "hello", "Team")
            : operation === "connect"
              ? model.connect("new.example.test")
              : model[operation]("one");
    assert.equal(model.busy.peek(), true, operation);
    await tick();
    scope.value = "account-b:two";
    await tick();
    assert.equal(writeSignal?.aborted, true, operation);
    pending.resolve(
      json(
        operation === "checkout"
          ? { url: "https://checkout.example.test/old", orderId: "old" }
          : operation === "search"
            ? {
                quote: {
                  name: "old.example.test",
                  registrable: true,
                  registrationAmount: 1500,
                  renewalAmount: 1500,
                  currency: "USD",
                  reason: null,
                },
              }
            : operation === "mailbox"
              ? { mailbox: { id: "old", address: "hello@one.example.test", name: "Team" } }
              : { domain: domain("old") },
      ),
    );
    assert.equal(await submitted, operation === "checkout" ? null : false, operation);
    assert.deepEqual(
      model.domains.peek().map((row) => row.id),
      ["two"],
      operation,
    );
    assert.equal(model.quote.peek(), null, operation);
    assert.equal(model.error.peek(), null, operation);
    assert.equal(model.busy.peek(), false, operation);
    model[Symbol.dispose]();
  }
});

test("domain list failure is visible and retry recovers without partial list publication", async () => {
  const scope = signal<string | null>("one");
  let online = false;
  const model = new DomainsModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url) => {
        if (String(url) === "/api/domain-orders") {
          if (!online)
            return json(
              { error: { code: "unavailable", message: "Could not load domain orders." } },
              503,
            );
          return json({
            orders: [
              {
                id: "order",
                domainId: "one",
                amount: 1500,
                currency: "USD",
                state: "refund_required",
                createdAt: "2026-10-10T00:00:00Z",
              },
            ],
          });
        }
        return json(list("one"));
      },
    }),
    scope,
  );
  await tick();
  assert.equal(model.status.peek(), "error");
  assert.equal(model.error.peek(), "Could not load domain orders.");
  assert.deepEqual(model.domains.peek(), []);
  online = true;
  assert.equal(await model.load(), true);
  assert.equal(model.status.peek(), "ready");
  assert.equal(model.orders.peek()[0]?.state, "refund_required");
  model[Symbol.dispose]();
});

test("confirmed connect survives blocked parallel refresh and failed setup remains retryable", async () => {
  const scope = signal<string | null>("one"),
    pending = deferred<Response>();
  let ready = false,
    gets = 0;
  const model = new DomainsModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "GET") {
          gets++;
          return String(url) === "/api/domain-orders" ? json({ orders: [] }) : json(list("one"));
        }
        if (String(url).endsWith("/setup")) {
          if (!ready) throw new ApiError(0, "network_error", "Could not reach the server.");
          return json({ domain: { ...domain("new"), state: "active" } });
        }
        return pending.promise;
      },
    }),
    scope,
  );
  await tick();
  const connected = model.connect("new.example.test");
  assert.equal(await model.load(), false);
  assert.equal(gets, 2);
  pending.resolve(json({ domain: domain("new") }));
  assert.equal(await connected, true);
  assert.deepEqual(
    model.domains.peek().map((row) => row.id),
    ["one", "new"],
  );
  assert.equal(await model.setup("new"), false);
  assert.equal(model.error.peek(), "Could not reach the server.");
  ready = true;
  assert.equal(await model.setup("new"), true);
  assert.equal(model.error.peek(), null);
  assert.equal(model.domains.peek().find((row) => row.id === "new")?.state, "active");
  model[Symbol.dispose]();
});

test("domain and mailbox writes publish a revision and the created address", async () => {
  const scope = signal<string | null>("one");
  const model = new DomainsModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "GET")
          return String(url) === "/api/domain-orders" ? json({ orders: [] }) : json(list("one"));
        if (String(url).endsWith("/setup"))
          return json({ domain: { ...domain("one"), state: "active" } });
        if (String(url) === "/api/mailboxes")
          return json(
            { mailbox: { id: "box", address: "hello@one.example.test", name: "hello" } },
            201,
          );
        return json({ quote: null });
      },
    }),
    scope,
  );
  await tick();
  assert.equal(model.revision.peek(), 0);
  assert.equal(await model.setup("one"), true);
  assert.equal(model.revision.peek(), 1);
  assert.equal(await model.mailbox("one", "hello", "hello"), true);
  assert.equal(model.revision.peek(), 2);
  assert.equal(model.notice.peek(), "hello@one.example.test created.");
  assert.equal(await model.setup("one"), true);
  assert.equal(model.notice.peek(), "");
  scope.value = "two";
  assert.equal(model.notice.peek(), "");
  model[Symbol.dispose]();
});
