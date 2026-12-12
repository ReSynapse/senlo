import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import {
  MailForwardingModel,
  ForwardingConfirmationModel,
} from "../../src/core/models/mail-forwarding.ts";
import type {
  ForwardDestination,
  ForwardRule,
  ForwardDelivery,
} from "../../src/core/contracts/mail-forwarding.ts";

const destinationId = "00000000-0000-4000-8000-000000000001",
  ruleId = "00000000-0000-4000-8000-000000000002";
const tick = () => new Promise<void>((done) => setTimeout(done, 0));
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const failure = (status = 503) =>
  json({ error: { code: "unavailable", message: "Refresh required." } }, status);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}
const destination: ForwardDestination = {
  id: destinationId,
  address: "external@example.test",
  state: "verified",
  revision: 0,
  createdAt: 1,
  expiresAt: 100000,
  sentAt: 1,
  verifiedAt: 1,
  verificationError: null,
};
const rule: ForwardRule = {
  id: ruleId,
  mailboxId: "box",
  destinationId,
  name: "Business copies",
  enabled: true,
  conditions: { fromContains: "", toContains: "", subjectContains: "business", bodyContains: "" },
  categoryId: null,
  invoiceCondition: null,
  revision: 0,
  createdAt: 1,
};
const delivery: ForwardDelivery = {
  id: "delivery",
  mailId: "mail",
  mailboxId: "box",
  destinationId,
  destinationRevision: 0,
  addressSnapshot: destination.address,
  envelopeFrom: "sender@example.test",
  matchingRules: [{ id: ruleId, revision: 0 }],
  state: "unknown",
  spamBlocked: false,
  phase: "sending",
  revision: 1,
  attempts: 1,
  nextAttemptAt: 0,
  leaseUntil: 0,
  providerMessageId: null,
  reason: "acceptance_unknown",
  createdAt: 1,
  updatedAt: 1,
};
function lists(url: string) {
  const path = new URL(url, "https://app.test").pathname;
  if (path === "/api/mailboxes")
    return json({
      mailboxes: [{ id: "box", address: "owner@example.test", name: "Business" }],
      classificationAvailable: false,
      deliveryMode: "local",
    });
  if (path === "/api/categories")
    return json({
      categories: [{ id: "invoices", name: "Invoices", description: "Bills", color: "rose" }],
    });
  if (path === "/api/mail-forwarding/destinations")
    return json({ destinations: [destination], nextCursor: null });
  if (path === "/api/mail-forwarding/rules") return json({ rules: [rule], nextCursor: null });
  if (path === "/api/mail-forwarding/deliveries")
    return json({ deliveries: [delivery], nextCursor: null });
  throw new Error(`Unexpected test request ${path}`);
}
test("forwarding authority changes clear private rows/forms and abort old reads", async () => {
  const scope = signal<string | null>("owner:workspace"),
    held = deferred<Response>(),
    signals: AbortSignal[] = [];
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (_url, init) => {
        signals.push(init!.signal as AbortSignal);
        return held.promise;
      },
    }),
    scope,
    () => destinationId,
  );
  try {
    model.destination.fields.address.value = "private@example.test";
    model.rule.fields.name.value = "Private rule";
    scope.value = null;
    held.resolve(json({ destinations: [destination], nextCursor: null }));
    await tick();
    assert.ok(signals.every((entry) => entry.aborted));
    assert.deepEqual(model.destinations.peek(), []);
    assert.deepEqual(model.rules.peek(), []);
    assert.deepEqual(model.deliveries.peek(), []);
    assert.equal(model.destination.fields.address.peek(), "");
    assert.equal(model.rule.fields.name.peek(), "");
    assert.equal(model.canWrite.peek(), false);
    assert.equal(model.error.peek(), null);
  } finally {
    model[Symbol.dispose]();
  }
});
test("a quiet background reload adds no notice; an explicit one asks for review", async () => {
  const model = new MailForwardingModel(
    createApiClient({ baseUrl: "", fetch: async (url) => lists(String(url)) }),
    signal("owner:workspace"),
    () => destinationId,
  );
  try {
    await tick();
    assert.equal(model.status.peek(), "ready");
    assert.equal(await model.refresh({ quiet: true }), true);
    assert.equal(model.notice.peek(), "");
    assert.equal(await model.refresh(), true);
    assert.match(model.notice.peek(), /Forwarding refreshed/);
  } finally {
    model[Symbol.dispose]();
  }
});
test("ambiguous destination creation is reconciled by an owned read without another challenge", async () => {
  let creates = 0;
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          creates++;
          return failure();
        }
        if (String(url).endsWith(`/destinations/${destinationId}`)) return json({ destination });
        return lists(String(url));
      },
    }),
    signal("owner:workspace"),
    () => destinationId,
  );
  try {
    await tick();
    model.destination.fields.address.value = destination.address;
    assert.equal(await model.destination.submit(), false);
    assert.equal(model.pendingDestinationId.peek(), destinationId);
    assert.equal(model.canWrite.peek(), false);
    assert.equal(await model.destination.submit(), false);
    assert.equal(creates, 1);
    assert.equal(await model.refresh(), true);
    assert.equal(model.pendingDestinationId.peek(), null);
    assert.equal(model.destination.fields.address.peek(), "");
    assert.match(model.notice.peek(), /confirmed by the server/);
    assert.equal(creates, 1);
  } finally {
    model[Symbol.dispose]();
  }
});
test("a confirmed absent destination retries the identical UUID and frozen input", async () => {
  const bodies: unknown[] = [];
  let attempts = 0;
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          bodies.push(JSON.parse(String(init.body)));
          return ++attempts === 1 ? failure() : json({ destination });
        }
        if (String(url).endsWith(`/destinations/${destinationId}`)) return failure(404);
        return lists(String(url));
      },
    }),
    signal("owner:workspace"),
    () => destinationId,
  );
  try {
    await tick();
    model.destination.fields.address.value = destination.address;
    await model.destination.submit();
    await model.refresh();
    model.destination.fields.address.value = "changed-input@example.test";
    assert.equal(await model.destination.submit(), true);
    assert.deepEqual(bodies, [
      { id: destinationId, address: destination.address },
      { id: destinationId, address: destination.address },
    ]);
  } finally {
    model[Symbol.dispose]();
  }
});
test("a malformed success receipt preserves the create identity and blocks another write until reconciled", async () => {
  let creates = 0;
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          creates++;
          return json({});
        }
        if (String(url).endsWith(`/destinations/${destinationId}`)) return json({ destination });
        return lists(String(url));
      },
    }),
    signal("owner:workspace"),
    () => destinationId,
  );
  try {
    await tick();
    model.destination.fields.address.value = destination.address;
    assert.equal(await model.destination.submit(), false);
    assert.equal(model.stale.peek(), true);
    assert.equal(model.pendingDestinationId.peek(), destinationId);
    assert.equal(await model.destination.submit(), false);
    assert.equal(creates, 1);
    await model.refresh();
    assert.equal(model.pendingDestinationId.peek(), null);
  } finally {
    model[Symbol.dispose]();
  }
});
test("a definite create conflict refreshes authority without trapping the user in an immutable rejected request", async () => {
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => (init?.method === "POST" ? failure(409) : lists(String(url))),
    }),
    signal("owner:workspace"),
    () => destinationId,
  );
  try {
    await tick();
    model.destination.fields.address.value = destination.address;
    assert.equal(await model.destination.submit(), false);
    assert.equal(model.stale.peek(), true);
    assert.equal(model.pendingDestinationId.peek(), null);
    assert.equal(model.canWrite.peek(), false);
    await model.refresh();
    assert.equal(model.canWrite.peek(), true);
    model.destination.fields.address.value = "different@example.test";
    assert.equal(model.destination.fields.address.peek(), "different@example.test");
  } finally {
    model[Symbol.dispose]();
  }
});
test("ambiguous rule creates reconcile outside the first page with their original UUID", async () => {
  let creates = 0;
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          creates++;
          return failure();
        }
        if (String(url).endsWith(`/rules/${ruleId}`)) return json({ rule });
        if (String(url).endsWith("/rules")) return json({ rules: [], nextCursor: "next-page" });
        return lists(String(url));
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await tick();
    model.rule.fields.name.value = rule.name;
    assert.equal(await model.rule.submit(), false);
    assert.equal(model.pendingRuleId.peek(), ruleId);
    assert.equal(await model.refresh(), true);
    assert.equal(creates, 1);
    assert.equal(model.pendingRuleId.peek(), null);
    assert.equal(model.rules.peek()[0]?.id, ruleId);
  } finally {
    model[Symbol.dispose]();
  }
});
test("revision conflict blocks other writes until refresh and a new edit uses the current revision", async () => {
  let edits = 0,
    revision = 0;
  const bodies: { revision: number }[] = [];
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "PUT") {
          bodies.push(JSON.parse(String(init.body)));
          if (++edits === 1) {
            revision = 4;
            return failure(409);
          }
          return json({ rule: { ...rule, revision: 5 } });
        }
        if (String(url).endsWith("/rules"))
          return json({ rules: [{ ...rule, revision }], nextCursor: null });
        return lists(String(url));
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await tick();
    model.editRule(model.rules.peek()[0]!);
    model.rule.fields.name.value = "Changed";
    assert.equal(await model.rule.submit(), false);
    assert.equal(model.stale.peek(), true);
    assert.equal(await model.disableDestination(destination), false);
    await model.refresh();
    assert.equal(model.editingRule.peek(), null);
    model.editRule(model.rules.peek()[0]!);
    model.rule.fields.name.value = "Reviewed change";
    assert.equal(await model.rule.submit(), true);
    assert.deepEqual(
      bodies.map((body) => body.revision),
      [0, 4],
    );
  } finally {
    model[Symbol.dispose]();
  }
});
test("an old create completion cannot clear a new account's pending create", async () => {
  const scope = signal<string | null>("account-a:workspace"),
    first = deferred<Response>(),
    second = deferred<Response>();
  let creates = 0;
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) =>
        init?.method === "POST"
          ? ++creates === 1
            ? first.promise
            : second.promise
          : lists(String(url)),
    }),
    scope,
    () => (creates ? ruleId : destinationId),
  );
  try {
    await tick();
    model.destination.fields.address.value = "first@example.test";
    const old = model.destination.submit();
    await tick();
    scope.value = "account-b:workspace";
    await tick();
    model.destination.fields.address.value = "second@example.test";
    const next = model.destination.submit();
    await tick();
    first.resolve(json({ destination }));
    await old;
    assert.equal(model.pendingDestinationId.peek(), ruleId);
    assert.equal(model.busy.peek(), true);
    second.resolve(
      json({ destination: { ...destination, id: ruleId, address: "second@example.test" } }),
    );
    await next;
    assert.equal(model.pendingDestinationId.peek(), null);
    assert.equal(model.destinations.peek()[0]?.address, "second@example.test");
  } finally {
    model[Symbol.dispose]();
  }
});
test("unsafe and unknown delivery cannot be retried, while explicit unknown resolution uses its reviewed revision", async () => {
  const bodies: unknown[] = [];
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          bodies.push(JSON.parse(String(init.body)));
          return json({ delivery: { ...delivery, state: "sent", phase: "idle", revision: 2 } });
        }
        return lists(String(url));
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await tick();
    assert.equal(await model.retry(delivery), false);
    assert.equal(
      await model.retry({ ...delivery, state: "failed", reason: "source_corrupt" }),
      false,
    );
    assert.equal(await model.resolve(delivery, "sent"), true);
    assert.deepEqual(bodies, [{ revision: 1, outcome: "sent" }]);
    assert.equal(model.deliveries.peek()[0]?.state, "sent");
    assert.match(model.notice.peek(), /No new copy was sent/);
  } finally {
    model[Symbol.dispose]();
  }
});
test("only a held copy offers review; release posts its reviewed revision and reports a policy cancellation honestly", async () => {
  const posts: { path: string; body: unknown }[] = [];
  let next: ForwardDelivery["state"] = "pending";
  const held: ForwardDelivery = {
    ...delivery,
    state: "held",
    phase: "idle",
    revision: 0,
    attempts: 0,
    reason: "sender_unverified",
  };
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          posts.push({
            path: new URL(String(url), "https://app.test").pathname,
            body: JSON.parse(String(init.body)),
          });
          return json({ delivery: { ...held, state: next, revision: 1 } });
        }
        return lists(String(url));
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await tick();
    assert.equal(await model.review(delivery, "release"), false);
    assert.equal(await model.review({ ...held, spamBlocked: true }, "release"), false);
    assert.equal(posts.length, 0);
    assert.equal(await model.review(held, "release"), true);
    assert.deepEqual(posts[0], {
      path: "/api/mail-forwarding/deliveries/delivery/review",
      body: { revision: 0, decision: "release" },
    });
    assert.match(model.notice.peek(), /queued for forwarding/);
    next = "cancelled";
    assert.equal(await model.review(held, "release"), true);
    assert.match(model.notice.peek(), /policy changed/);
    assert.equal(await model.review(held, "discard"), true);
    assert.match(model.notice.peek(), /discarded/);
  } finally {
    model[Symbol.dispose]();
  }
});
test("delivery paging uses its explicit cursor and a role change discards the late private page", async () => {
  const held = deferred<Response>(),
    scope = signal<string | null>("owner:workspace");
  let requested = "";
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url) => {
        const value = new URL(String(url), "https://app.test");
        if (value.pathname.endsWith("/deliveries")) {
          if (value.searchParams.has("cursor")) {
            requested = value.searchParams.get("cursor")!;
            return held.promise;
          }
          return json({ deliveries: [delivery], nextCursor: "next" });
        }
        return lists(String(url));
      },
    }),
    scope,
    () => ruleId,
  );
  try {
    await tick();
    assert.equal(model.deliveryCursor.peek(), "next");
    const more = model.more("deliveries");
    await tick();
    assert.equal(requested, "next");
    scope.value = null;
    held.resolve(json({ deliveries: [{ ...delivery, id: "second" }], nextCursor: null }));
    assert.equal(await more, false);
    assert.deepEqual(model.deliveries.peek(), []);
    assert.equal(model.deliveryCursor.peek(), null);
  } finally {
    model[Symbol.dispose]();
  }
});
test("a confirmed mutation receipt remains visible when a later explicit refresh fails", async () => {
  let changed = false;
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "PUT") {
          changed = true;
          return json({ rule: { ...rule, enabled: false, revision: 1 } });
        }
        return changed ? failure() : lists(String(url));
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await tick();
    assert.equal(await model.disableRule(rule), true);
    assert.equal(model.rules.peek()[0]?.enabled, false);
    assert.match(model.notice.peek(), /Rule disabled/);
    assert.equal(await model.refresh(), false);
    assert.equal(model.rules.peek()[0]?.enabled, false);
    assert.equal(model.rules.peek()[0]?.revision, 1);
    assert.equal(model.canWrite.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});
test("a disabled destination can request a new confirmation using its reviewed revision", async () => {
  const bodies: unknown[] = [];
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          assert.match(String(url), /\/resend$/);
          bodies.push(JSON.parse(String(init.body)));
          return json({
            destination: { ...destination, state: "pending", revision: 3, verifiedAt: null },
          });
        }
        return lists(String(url));
      },
    }),
    signal("owner:workspace"),
    () => destinationId,
  );
  try {
    await tick();
    assert.equal(await model.resend({ ...destination, state: "disabled", revision: 2 }), true);
    assert.deepEqual(bodies, [{ revision: 2 }]);
    assert.equal(model.destinations.peek()[0]?.state, "pending");
  } finally {
    model[Symbol.dispose]();
  }
});
test("confirmation never posts on mount, requires an explicit valid token action and ignores a replaced link", async () => {
  const token = signal("a".repeat(64)),
    held = deferred<Response>();
  let calls = 0;
  const model = new ForwardingConfirmationModel(
    createApiClient({
      baseUrl: "",
      fetch: async () => {
        calls++;
        return held.promise;
      },
    }),
    token,
  );
  try {
    await tick();
    assert.equal(calls, 0);
    const pending = model.confirm();
    await tick();
    token.value = "b".repeat(64);
    held.resolve(json({ confirmed: true }));
    assert.equal(await pending, false);
    assert.equal(model.confirmed.peek(), false);
    token.value = "invalid";
    assert.equal(await model.confirm(), false);
    assert.equal(calls, 1);
  } finally {
    model[Symbol.dispose]();
  }
});
