import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import {
  forwardRuleEditInput,
  forwardRuleInput,
  forwardRuleSchema,
  type ForwardRule,
} from "../../src/core/contracts/mail-forwarding.ts";
import type { InvoicePreview } from "../../src/core/contracts/mail-extraction-preview.ts";
import {
  MailForwardingModel,
  invoiceConditionSummary,
} from "../../src/core/models/mail-forwarding.ts";

const ruleId = "00000000-0000-4000-8000-000000000002";
const destinationId = "00000000-0000-4000-8000-000000000001";
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const failure = (status = 503) =>
  json({ error: { code: "unavailable", message: "Request not confirmed." } }, status);
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}
const rule: ForwardRule = {
  id: ruleId,
  mailboxId: "box",
  destinationId,
  name: "Reviewed invoices",
  enabled: true,
  conditions: { fromContains: "", toContains: "", subjectContains: "", bodyContains: "" },
  categoryId: null,
  revision: 3,
  createdAt: 1,
  invoiceCondition: { comparison: "gt", amountMinor: 100000, currency: "EUR", mode: "review" },
};
const destination = {
  id: destinationId,
  address: "accounting@example.test",
  state: "verified",
  revision: 0,
  createdAt: 1,
  expiresAt: 100000,
  sentAt: 1,
  verifiedAt: 1,
  verificationError: null,
};
const message = {
  id: "owned-message",
  mailboxId: "box",
  from: "billing@example.test",
  to: "owner@example.test",
  senderName: "Billing",
  subject: "Invoice 42",
  text: "Invoice total: EUR 1234.56",
  folder: "inbox",
  unread: true,
  starred: false,
  categoryId: null,
  confidence: null,
  classificationModel: null,
  receivedAt: "2026-10-26T12:00:00.000Z",
  replyToId: null,
  isDemo: false,
  deliveryState: "received",
};
function preview(overrides: Partial<InvoicePreview> = {}): InvoicePreview {
  return {
    ruleId,
    ruleRevision: 3,
    mailId: message.id,
    extractionId: "owned-extraction",
    state: "pending",
    outcome: "unknown",
    reason: "pending",
    condition: rule.invoiceCondition!,
    evidence: null,
    nextAttemptAt: 10,
    reviewRequired: true,
    ...overrides,
  };
}
function lists(url: URL) {
  switch (url.pathname) {
    case "/api/mailboxes":
      return json({
        mailboxes: [{ id: "box", address: "owner@example.test", name: "Business" }],
        classificationAvailable: false,
        deliveryMode: "local",
      });
    case "/api/categories":
      return json({ categories: [] });
    case "/api/mail-forwarding/destinations":
      return json({ destinations: [destination], nextCursor: null });
    case "/api/mail-forwarding/rules":
      return json({ rules: [rule], nextCursor: null });
    case "/api/mail-forwarding/deliveries":
      return json({ deliveries: [], nextCursor: null });
    case "/api/mail":
      return json({ messages: [message], nextCursor: null });
    default:
      throw new Error(`Unexpected fixture path: ${url.pathname}`);
  }
}
async function selectMessage(model: MailForwardingModel) {
  await tick();
  model.selectPreviewRule(model.rules.peek()[0]!);
  await tick();
  model.selectPreviewMail(message.id);
  assert.equal(model.canPreviewStart.peek(), true);
}

test("invoice rule contracts default creation and old responses to null while edit omission remains absent", () => {
  const { invoiceCondition: _condition, ...legacy } = rule;
  assert.equal(forwardRuleInput.parse(legacy).invoiceCondition, null);
  assert.equal(forwardRuleSchema.parse(legacy).invoiceCondition, null);
  const { id: _id, createdAt: _created, ...edit } = legacy;
  assert.equal(Object.hasOwn(forwardRuleEditInput.parse(edit), "invoiceCondition"), false);
  assert.equal(
    forwardRuleEditInput.parse({ ...edit, invoiceCondition: null }).invoiceCondition,
    null,
  );
  assert.equal(
    forwardRuleInput.safeParse({
      ...rule,
      invoiceCondition: { ...rule.invoiceCondition, mode: "automatic" },
    }).success,
    false,
  );
});

test("invoice form sends exact minor units and review mode without UI-only fields or rounding", async () => {
  const bodies: Record<string, unknown>[] = [];
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          bodies.push(body);
          return json({ rule: { ...body, revision: 0, createdAt: 1 } });
        }
        return lists(new URL(String(url), "https://app.test"));
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await tick();
    model.rule.fields.name.value = "Invoice total";
    model.invoiceEnabled.value = true;
    model.invoiceAmount.value = "19.99";
    model.invoiceCurrency.value = "USD";
    model.invoiceComparison.value = "gte";
    assert.equal(await model.rule.submit(), true);
    assert.deepEqual(bodies[0]!.invoiceCondition, {
      comparison: "gte",
      amountMinor: 1999,
      currency: "USD",
      mode: "review",
    });
    assert.equal(Object.hasOwn(bodies[0]!, "invoiceAmount"), false);
    for (const value of ["19.999", "1,234", "1e3", "-1.00", "1000000000.01"]) {
      model.invoiceEnabled.value = true;
      model.invoiceAmount.value = value;
      assert.equal(model.canSaveRule.peek(), false, value);
      assert.ok(model.invoiceAmountError.peek(), value);
    }
    assert.match(invoiceConditionSummary(rule.invoiceCondition!), /greater than EUR 1000\.00/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("an ambiguous invoice rule create retries its immutable original facts with the original identity", async () => {
  const bodies: Record<string, unknown>[] = [];
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        const parsed = new URL(String(url), "https://app.test");
        if (init?.method === "POST") {
          bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return bodies.length === 1
            ? failure()
            : json({ rule: { ...bodies[0], revision: 0, createdAt: 1 } });
        }
        if (parsed.pathname === `/api/mail-forwarding/rules/${ruleId}`) return failure(404);
        return lists(parsed);
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await tick();
    model.rule.fields.name.value = "Original invoice rule";
    model.invoiceEnabled.value = true;
    model.invoiceAmount.value = "19.99";
    assert.equal(await model.rule.submit(), false);
    assert.equal(await model.refresh(), true);
    model.invoiceAmount.value = "99.99";
    model.invoiceCurrency.value = "GBP";
    assert.equal(await model.rule.submit(), true);
    assert.deepEqual(bodies[1], bodies[0]);
    assert.deepEqual(bodies[0]!.invoiceCondition, {
      comparison: "gt",
      amountMinor: 1999,
      currency: "EUR",
      mode: "review",
    });
  } finally {
    model[Symbol.dispose]();
  }
});

test("editing and disabling saved invoice rules preserve the reviewed condition unless explicitly removed", async () => {
  const bodies: Record<string, unknown>[] = [];
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (init?.method === "PUT") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          bodies.push(body);
          return json({ rule: { ...rule, ...body, revision: Number(body.revision) + 1 } });
        }
        return lists(new URL(String(url), "https://app.test"));
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await tick();
    model.editRule(model.rules.peek()[0]!);
    assert.equal(model.invoiceEnabled.peek(), true);
    assert.equal(model.invoiceAmount.peek(), "1000.00");
    model.editRule(model.rules.peek()[0]!);
    assert.deepEqual(model.rule.fields.invoiceCondition.peek(), rule.invoiceCondition);
    assert.equal(await model.rule.submit(), true);
    assert.deepEqual(bodies[0]!.invoiceCondition, rule.invoiceCondition);
    assert.equal(await model.disableRule(model.rules.peek()[0]!), true);
    assert.deepEqual(bodies[1]!.invoiceCondition, rule.invoiceCondition);
    model.editRule(model.rules.peek()[0]!);
    model.invoiceEnabled.value = false;
    assert.equal(await model.rule.submit(), true);
    assert.equal(bodies[2]!.invoiceCondition, null);
  } finally {
    model[Symbol.dispose]();
  }
});

test("preview uses a saved rule and selected owned non-draft source; checks never repeat POST", async () => {
  const requests: { method: string; url: URL; body?: unknown }[] = [];
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        const parsed = new URL(String(url), "https://app.test");
        if (parsed.pathname.endsWith("/preview")) {
          requests.push({
            method: init?.method ?? "GET",
            url: parsed,
            ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
          });
          return json({
            preview: preview(
              init?.method === "POST" ? {} : { state: "ready", outcome: "no_match", reason: null },
            ),
          });
        }
        if (parsed.pathname === "/api/mail") {
          assert.equal(parsed.searchParams.get("mailboxId"), "box");
          return json({
            messages: [
              message,
              { ...message, id: "draft", folder: "drafts" },
              { ...message, id: "foreign-box", mailboxId: "other" },
            ],
            nextCursor: null,
          });
        }
        return lists(parsed);
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await selectMessage(model);
    assert.deepEqual(
      model.previewMailOptions.peek().map((item) => item.id),
      [message.id],
    );
    model.selectPreviewMail("foreign-box");
    assert.equal(model.previewMailId.peek(), message.id);
    assert.equal(await model.startPreview(), true);
    assert.equal(model.canPreviewStart.peek(), false);
    assert.equal(await model.checkPreview(), true);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0]!.body, { revision: 3, mailId: message.id });
    assert.equal(requests[1]!.method, "GET");
    assert.equal(requests[1]!.url.searchParams.get("extractionId"), "owned-extraction");
    assert.equal(model.previewResult.peek()?.outcome, "no_match");
  } finally {
    model[Symbol.dispose]();
  }
});

test("confirmed unfinished previews can resume the exact binding without a background grant", async () => {
  for (const state of ["pending", "processing", "ready", "unknown"] as const) {
    const bodies: unknown[] = [];
    const model = new MailForwardingModel(
      createApiClient({
        baseUrl: "",
        fetch: async (url, init) => {
          const parsed = new URL(String(url), "https://app.test");
          if (!parsed.pathname.endsWith("/preview")) return lists(parsed);
          if (init?.method === "POST") bodies.push(JSON.parse(String(init.body)));
          return json({ preview: preview({ state }) });
        },
      }),
      signal("owner:workspace"),
      () => ruleId,
    );
    try {
      await selectMessage(model);
      assert.equal(await model.startPreview(), true);
      const unfinished = state === "pending" || state === "processing";
      assert.equal(model.previewNeedsResume.peek(), unfinished);
      assert.equal(model.previewUnconfirmed.peek(), false);
      assert.equal(await model.checkPreview(), true);
      assert.equal(bodies.length, 1, "read-only checks cannot dispatch");
      assert.equal(await model.retryPreview(), unfinished);
      assert.equal(bodies.length, unfinished ? 2 : 1);
      if (unfinished)
        assert.deepEqual(bodies[1], {
          revision: 3,
          mailId: message.id,
          extractionId: "owned-extraction",
        });
      assert.equal(model.pendingPreviewAttempt.peek()?.extractionId, "owned-extraction");
    } finally {
      model[Symbol.dispose]();
    }
  }
});

test("unknown preview admission retains the exact request until a check permits an unchanged retry", async () => {
  const bodies: unknown[] = [];
  let gets = 0;
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        const parsed = new URL(String(url), "https://app.test");
        if (parsed.pathname.endsWith("/preview")) {
          if (init?.method === "POST") {
            bodies.push(JSON.parse(String(init.body)));
            return bodies.length === 1 ? failure() : json({ preview: preview() });
          }
          gets++;
          return json({
            preview: preview({ extractionId: null, state: "unknown", reason: "unavailable" }),
          });
        }
        return lists(parsed);
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await selectMessage(model);
    assert.equal(await model.startPreview(), false);
    assert.equal(model.previewUnconfirmed.peek(), true);
    assert.equal(await model.retryPreview(), false);
    assert.equal(await model.refresh(), false);
    model.selectPreviewMail("other");
    assert.equal(model.previewMailId.peek(), message.id);
    assert.equal(await model.checkPreview(), true);
    assert.equal(gets, 1);
    assert.equal(model.canPreviewRetry.peek(), true);
    assert.equal(await model.retryPreview(), true);
    assert.deepEqual(bodies, [
      { revision: 3, mailId: message.id },
      { revision: 3, mailId: message.id },
    ]);
    assert.equal(model.previewUnconfirmed.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a complete matching preview retains source evidence and human-review authority without another write", async () => {
  const context = message.text;
  const amountStart = context.indexOf("1234.56"),
    currencyStart = context.indexOf("EUR");
  const result = preview({
    state: "ready",
    outcome: "match",
    reason: null,
    evidence: {
      binding: {
        mailId: message.id,
        contentSha256: "a".repeat(64),
        sourceSha256: null,
        schemaRevision: "invoice-total-v1",
        adapterRevision: "clairic-invoice-v1",
        model: "@cf/cloudflare/clairic",
        referenceDate: "2026-10-26",
      },
      facts: {
        amountMinor: 123456,
        currency: "EUR",
        confidence: 0.99,
        pNull: 0.01,
        amountLiteral: { text: "1234.56", start: amountStart, end: amountStart + 7 },
        currencyLiteral: { text: "EUR", start: currencyStart, end: currencyStart + 3 },
        context: { text: context, start: 0, end: context.length },
      },
    },
  });
  const posts: string[] = [];
  const model = new MailForwardingModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        const parsed = new URL(String(url), "https://app.test");
        if (init?.method === "POST") {
          posts.push(parsed.pathname);
          return json({ preview: result });
        }
        return lists(parsed);
      },
    }),
    signal("owner:workspace"),
    () => ruleId,
  );
  try {
    await selectMessage(model);
    assert.equal(await model.startPreview(), true);
    assert.equal(model.previewResult.peek()?.outcome, "match");
    assert.equal(model.previewResult.peek()?.reviewRequired, true);
    assert.equal(model.previewResult.peek()?.evidence?.facts.context.text, context);
    assert.deepEqual(model.deliveries.peek(), []);
    assert.deepEqual(posts, [`/api/mail-forwarding/rules/${ruleId}/preview`]);
  } finally {
    model[Symbol.dispose]();
  }
});

for (const change of ["editor", "workspace", "rule", "source"] as const)
  test(`a late invoice preview cannot publish after ${change} changes`, async () => {
    const held = deferred<Response>();
    const entered = deferred<void>();
    const scope = signal<string | null>("owner:workspace");
    let requestSignal: AbortSignal | undefined;
    const model = new MailForwardingModel(
      createApiClient({
        baseUrl: "",
        fetch: async (url, init) => {
          const parsed = new URL(String(url), "https://app.test");
          if (parsed.pathname.endsWith("/preview")) {
            requestSignal = init?.signal as AbortSignal;
            entered.resolve();
            return held.promise;
          }
          return lists(parsed);
        },
      }),
      scope,
      () => ruleId,
    );
    try {
      await selectMessage(model);
      const pending = model.startPreview();
      await entered.promise;
      if (change === "editor") model.rule.fields.name.value = "Changed editor";
      else if (change === "workspace") scope.value = null;
      else if (change === "rule") model.rules.value = [{ ...rule, revision: 4 }];
      else model.previewMailId.value = "other-message";
      held.resolve(json({ preview: preview({ state: "ready", outcome: "match" }) }));
      assert.equal(await pending, false);
      assert.equal(model.previewResult.peek(), null);
      if (change !== "source") assert.equal(requestSignal?.aborted, true);
    } finally {
      model[Symbol.dispose]();
    }
  });

test("malformed or mismatched preview receipts retain an unconfirmed request and display no evidence", async () => {
  for (const result of [
    {},
    { preview: preview({ mailId: "foreign-mail" }) },
    { preview: preview({ ruleRevision: 4 }) },
    { preview: preview({ condition: { ...rule.invoiceCondition!, amountMinor: 42 } }) },
    { preview: preview({ state: "ready", outcome: "match", evidence: null }) },
  ]) {
    const model = new MailForwardingModel(
      createApiClient({
        baseUrl: "",
        fetch: async (url, init) => {
          const parsed = new URL(String(url), "https://app.test");
          if (parsed.pathname.endsWith("/preview") && init?.method === "POST") return json(result);
          return lists(parsed);
        },
      }),
      signal("owner:workspace"),
      () => ruleId,
    );
    try {
      await selectMessage(model);
      assert.equal(await model.startPreview(), false);
      assert.equal(model.previewResult.peek(), null);
      assert.equal(model.previewUnconfirmed.peek(), true);
      assert.equal(model.pendingPreviewAttempt.peek()?.mailId, message.id);
    } finally {
      model[Symbol.dispose]();
    }
  }
});
