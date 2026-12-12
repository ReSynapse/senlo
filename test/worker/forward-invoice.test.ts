import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { registerStorageFailureDiagnostics } from "../support/storage-diagnostics.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  category,
  forwardDelivery,
  forwardDestination,
  forwardRule,
  mail,
  mailbox,
  mailExtraction,
  mailOriginal,
  workspaceAiSetting,
} from "../../src/worker/db/schema/index.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import {
  ownedForwardDelivery,
  processForwardDeliveries,
  reviewHeldForwardDelivery,
  resolveUnknownForwardDelivery,
} from "../../src/worker/forward-delivery.ts";
import { evaluateCategoryForwarding } from "../../src/worker/forward-category.ts";
import { processMailExtractions } from "../../src/worker/mail-extraction-jobs.ts";
import { createForwardRule, updateForwardRule } from "../../src/worker/mail-forwarding.ts";
import {
  MAX_FORWARD_RULES,
  forwardRuleInput,
  forwardRuleEditInput,
} from "../../src/core/contracts/mail-forwarding.ts";
import type { InvoiceCondition } from "../../src/core/contracts/mail-extraction.ts";
import type { AppBindings } from "../../src/worker/env.ts";

registerStorageFailureDiagnostics();
const invoice: InvoiceCondition = {
  comparison: "gt",
  amountMinor: 100000,
  currency: "EUR",
  mode: "review",
};
type ResponseMode = "ready" | "null" | "low" | "throw";

/** Local SQLite can accept more bindings than hosted D1. Keep the hosted cap
 * active while exercising the actual publication/release/send statements. */
function enforceD1BindingLimit(env: AppBindings) {
  const database = env.DB;
  let largest = 0;
  env.DB = new Proxy(database, {
    get(target, key) {
      if (key === "prepare")
        return (statement: string) => {
          const prepared = target.prepare(statement);
          return new Proxy(prepared, {
            get(query, property) {
              if (property === "bind")
                return (...values: unknown[]) => {
                  largest = Math.max(largest, values.length);
                  assert.ok(
                    values.length <= 100,
                    `D1 statement has ${values.length} bindings; limit is 100.`,
                  );
                  return query.bind(...values);
                };
              const value = Reflect.get(query, property, query);
              return typeof value === "function" ? value.bind(query) : value;
            },
          });
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return () => largest;
}

async function setup(options: { categoryRequired?: boolean; response?: ResponseMode } = {}) {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    await t.signUp("invoice-forward-owner@example.test");
    const db = createDb(t.env.DB),
      [candidateBox] = await db.select().from(mailbox);
    assert.ok(candidateBox);
    const box = candidateBox;
    const categories = await db
      .select()
      .from(category)
      .where(eq(category.organizationId, box.organizationId));
    const invoices = categories.find((item) => item.name === "Invoices"),
      work = categories.find((item) => item.name === "Work");
    assert.ok(invoices && work);
    const now = Date.now(),
      destinationId = crypto.randomUUID();
    await db.insert(forwardDestination).values({
      id: destinationId,
      organizationId: box.organizationId,
      address: "invoice-accounting@external.example.test",
      state: "verified",
      revision: 0,
      expiresAt: now,
      sentAt: now,
      verifiedAt: now,
      createdAt: now,
    });
    const rule = await createForwardRule(
      t.env,
      box.organizationId,
      forwardRuleInput.parse({
        id: crypto.randomUUID(),
        mailboxId: box.id,
        destinationId,
        name: "Large invoices",
        enabled: true,
        conditions: {},
        categoryId: options.categoryRequired ? invoices.id : null,
        invoiceCondition: invoice,
      }),
    );
    let response = options.response ?? "ready",
      choice = invoices.id,
      inferenceCalls = 0;
    const ai = {
      async run(model: string, input: { state: unknown }) {
        if (!model.includes("clairic"))
          return {
            answers: { category: { choice, probabilities: { [choice]: 0.99 } } },
          };
        inferenceCalls++;
        if (response === "throw") throw new Error("synthetic private provider failure");
        assert.equal(typeof input.state, "string");
        const text = input.state as string;
        function literal(value: string) {
          const start = text.indexOf(value);
          assert.ok(start >= 0, value);
          return {
            type: "text",
            value,
            guess: value,
            span: [start, start + value.length],
            confidence: 0.99,
            p_null: 0.001,
          };
        }
        return {
          model: "clairic",
          truncated: false,
          answers: {
            invoice_total: {
              type: "number",
              value: response === "null" ? null : 1250,
              guess: 1250,
              confidence: 0.99,
              p_null: response === "null" ? 1 : 0.001,
            },
            invoice_total_literal: {
              ...literal("1250.00"),
              confidence: response === "low" ? 0.5 : 0.99,
            },
            invoice_currency_literal: literal("EUR"),
            invoice_total_context: literal("Total due: EUR 1250.00"),
          },
          usage: { input_tokens: 100, output_tokens: 0 },
        };
      },
    };
    t.env.AI = ai as NonNullable<AppBindings["AI"]>;
    async function deliver(rawOverride?: Uint8Array) {
      const raw =
        rawOverride ??
        new TextEncoder().encode(
          [
            "From: Billing <billing@remote.example.test>",
            `To: ${box.address}`,
            "Subject: Invoice total",
            `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
            "Content-Type: text/plain; charset=utf-8",
            "",
            "Total due: EUR 1250.00",
            "",
          ].join("\r\n"),
        );
      const background: Promise<unknown>[] = [];
      const receipt = await receiveInbound(
        {
          from: "billing@remote.example.test",
          to: box.address,
          rawSize: raw.length,
          raw: new ReadableStream({
            start(controller) {
              controller.enqueue(raw);
              controller.close();
            },
          }),
          headers: new Headers(),
          setReject(reason) {
            throw new Error(reason);
          },
          forward: async () => ({ messageId: "unused" }),
          reply: async () => ({ messageId: "unused" }),
        },
        t.env,
        {
          waitUntil(promise) {
            background.push(promise);
          },
        },
        { dispatchForwarding: false },
      );
      await Promise.all(background);
      assert.ok(receipt);
      const rows = await db
        .select()
        .from(forwardDelivery)
        .where(
          and(
            eq(forwardDelivery.organizationId, box.organizationId),
            eq(forwardDelivery.mailId, receipt.mailId),
          ),
        );
      return { ...receipt, raw, rows };
    }
    const read = (id: string) => ownedForwardDelivery(db, box.organizationId, id);
    const sent: string[] = [];
    async function drain(id: string, prepare: () => Promise<void> = async () => {}) {
      return processForwardDeliveries(t.env, {
        deliveryIds: [id],
        organizationId: box.organizationId,
        transport: {
          provider: "captured-invoice-test",
          prepare,
          async send(message) {
            sent.push(message.deliveryId);
            return { messageId: "captured-invoice" };
          },
        },
      });
    }
    async function release(id: string) {
      const held = await read(id);
      return reviewHeldForwardDelivery(t.env, box.organizationId, id, {
        revision: held.revision,
        decision: "release",
      });
    }
    return {
      ...t,
      db,
      box,
      invoices,
      work,
      destinationId,
      rule,
      deliver,
      read,
      sent,
      drain,
      release,
      calls: () => inferenceCalls,
      setResponse(value: ResponseMode) {
        response = value;
      },
      setCategory(value: string) {
        choice = value;
      },
    };
  });
}

test("a saved invoice condition survives an older-client edit that omits the field", async () => {
  const t = await setup();
  try {
    const { id: _id, createdAt: _createdAt, ...saved } = t.rule;
    const input = forwardRuleEditInput.parse({
      ...saved,
      invoiceCondition: undefined,
      name: "Renamed",
    });
    const updated = await updateForwardRule(
      t.db,
      t.box.organizationId,
      t.rule.id,
      input,
      t.env.MAIL_DOMAIN,
    );
    assert.deepEqual(updated.invoiceCondition, invoice);
    const cleared = await updateForwardRule(
      t.db,
      t.box.organizationId,
      t.rule.id,
      { ...input, revision: updated.revision, invoiceCondition: null },
      t.env.MAIL_DOMAIN,
    );
    assert.equal(cleared.invoiceCondition, null);
  } finally {
    await t.dispose();
  }
});

test("captured live invoice inference is admitted with the original, held for review, deduplicated and sent once only after release", async () => {
  const t = await setup();
  try {
    const arrival = await t.deliver(),
      held = arrival.rows[0];
    assert.ok(held);
    assert.equal(held.state, "held");
    assert.equal(held.reason, "invoice_review_required");
    assert.equal(held.attempts, 0);
    assert.equal(held.classificationAttempts, 0);
    const [job] = await t.db.select().from(mailExtraction);
    assert.equal(job?.state, "ready");
    assert.deepEqual(held.matchingRules, [
      { id: t.rule.id, revision: 0, extractionId: job!.id, extractionRevision: job!.revision },
    ]);
    assert.equal((await t.db.select().from(mailOriginal)).length, 1);
    assert.equal(t.calls(), 1);
    await t.drain(held.id);
    assert.deepEqual(t.sent, []);
    const duplicate = await t.deliver(arrival.raw);
    assert.equal(duplicate.mailId, arrival.mailId);
    assert.equal((await t.db.select().from(mailExtraction)).length, 1);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 1);
    await processMailExtractions(t.env, { jobIds: [job!.id] });
    assert.equal(t.calls(), 1);
    assert.equal((await t.release(held.id)).state, "pending");
    await t.drain(held.id);
    await t.drain(held.id);
    assert.deepEqual(t.sent, [held.id]);
    assert.equal((await t.read(held.id)).attempts, 1);
  } finally {
    await t.dispose();
  }
});

test("100 matching invoice rules share one evidence proof and stay within the D1 binding cap through actual arrival, review and send", async () => {
  const t = await setup();
  try {
    assert.equal(MAX_FORWARD_RULES, 100);
    const largest = enforceD1BindingLimit(t.env);
    for (let index = 1; index < MAX_FORWARD_RULES; index++)
      await createForwardRule(
        t.env,
        t.box.organizationId,
        forwardRuleInput.parse({
          id: crypto.randomUUID(),
          mailboxId: t.box.id,
          destinationId: t.destinationId,
          name: `Invoice rule ${index}`,
          enabled: true,
          conditions: {},
          invoiceCondition: { ...invoice, amountMinor: 100000 + index },
        }),
      );
    const arrival = await t.deliver(),
      held = arrival.rows[0];
    assert.equal(arrival.rows.length, 1);
    assert.ok(held);
    assert.equal(held.state, "held");
    assert.equal(held.matchingRules.length, MAX_FORWARD_RULES);
    assert.equal(new Set(held.matchingRules.map((item) => item.extractionId)).size, 1);
    assert.equal(new Set(held.matchingRules.map((item) => item.extractionRevision)).size, 1);
    assert.equal((await t.db.select().from(mailExtraction)).length, 1);
    assert.equal(t.calls(), 1);
    assert.equal((await t.release(held.id)).state, "pending");
    await t.drain(held.id);
    await t.drain(held.id);
    assert.deepEqual(t.sent, [held.id]);
    assert.equal((await t.read(held.id)).attempts, 1);
    assert.ok(largest() > 0);
    assert.ok(largest() <= 100);
  } finally {
    await t.dispose();
  }
});

for (const mode of ["low", "throw"] as const)
  test(`uncertain captured invoice result retains incoming mail and never dispatches: ${mode}`, async () => {
    const t = await setup({ response: mode });
    try {
      const arrival = await t.deliver(),
        row = arrival.rows[0];
      assert.equal(row?.state, "cancelled");
      assert.equal(row?.attempts, 0);
      assert.equal((await t.db.select().from(mail).where(eq(mail.id, arrival.mailId))).length, 1);
      await t.drain(row!.id);
      assert.deepEqual(t.sent, []);
      assert.equal(t.calls(), 1);
    } finally {
      await t.dispose();
    }
  });

test("one complete same rule must satisfy category and invoice; mixed OR cannot combine partial matches", async () => {
  const t = await setup({ categoryRequired: true });
  try {
    await t.db
      .update(forwardRule)
      .set({ invoiceCondition: { ...invoice, comparison: "lt" } })
      .where(eq(forwardRule.id, t.rule.id));
    const second = await createForwardRule(
      t.env,
      t.box.organizationId,
      forwardRuleInput.parse({
        id: crypto.randomUUID(),
        mailboxId: t.box.id,
        destinationId: t.destinationId,
        name: "Work invoices",
        enabled: true,
        conditions: {},
        categoryId: t.work.id,
        invoiceCondition: invoice,
      }),
    );
    const arrival = await t.deliver();
    assert.equal(arrival.rows.length, 1);
    assert.equal(arrival.rows[0]!.state, "cancelled");
    assert.equal(arrival.rows[0]!.reason, "invoice_no_match");
    assert.equal(arrival.rows[0]!.matchingRules.length, 2);
    assert.ok(arrival.rows[0]!.matchingRules.some((item) => item.id === second.id));
    await t.drain(arrival.rows[0]!.id);
    assert.deepEqual(t.sent, []);
  } finally {
    await t.dispose();
  }
});

test("an unconditional substring rule remains independent of an unavailable invoice condition", async () => {
  const t = await setup({ response: "throw" });
  try {
    const plain = await createForwardRule(
      t.env,
      t.box.organizationId,
      forwardRuleInput.parse({
        id: crypto.randomUUID(),
        mailboxId: t.box.id,
        destinationId: t.destinationId,
        name: "Plain arrivals",
        enabled: true,
        conditions: {},
      }),
    );
    const arrival = await t.deliver();
    assert.equal(arrival.rows[0]?.state, "held");
    assert.deepEqual(arrival.rows[0]?.matchingRules, [{ id: plain.id, revision: 0 }]);
    assert.equal((await t.db.select().from(mailExtraction)).length, 0);
    assert.equal(t.calls(), 0);
    assert.equal((await t.release(arrival.rows[0]!.id)).state, "pending");
    await t.drain(arrival.rows[0]!.id);
    assert.equal(t.sent.length, 1);
  } finally {
    await t.dispose();
  }
});

const mutations = ["evidence_bytes", "condition_without_revision", "body"] as const;
for (const mutation of mutations)
  test(`invoice final authority changes during preparation cancel without dispatch: ${mutation}`, async () => {
    const t = await setup();
    try {
      const arrival = await t.deliver(),
        held = arrival.rows[0]!;
      assert.equal(held.state, "held");
      assert.equal((await t.release(held.id)).state, "pending");
      const extractionId = held.matchingRules[0]!.extractionId!;
      let preparations = 0;
      await t.drain(held.id, async () => {
        preparations++;
        if (mutation === "evidence_bytes") {
          const [job] = await t.db
            .select()
            .from(mailExtraction)
            .where(eq(mailExtraction.id, extractionId));
          assert.ok(job?.evidence);
          const raw = JSON.stringify({ facts: job.evidence.facts, binding: job.evidence.binding });
          await t.env.DB.prepare("UPDATE mail_extraction SET evidence=? WHERE id=?")
            .bind(raw, extractionId)
            .run();
        } else if (mutation === "condition_without_revision") {
          await t.db
            .update(forwardRule)
            .set({ invoiceCondition: { ...invoice, amountMinor: 1 } })
            .where(eq(forwardRule.id, t.rule.id));
        } else {
          await t.db
            .update(mail)
            .set({ text: "Total due: EUR 1.00" })
            .where(eq(mail.id, arrival.mailId));
        }
      });
      assert.equal(preparations, 1);
      assert.deepEqual(t.sent, []);
      const cancelled = await t.read(held.id);
      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.attempts, 0);
      assert.equal(t.calls(), 1);
    } finally {
      await t.dispose();
    }
  });

test("unknown delivery recovery uses pinned evidence without re-inference or blind resend", async () => {
  const t = await setup();
  try {
    const arrival = await t.deliver(),
      held = arrival.rows[0]!;
    await t.db
      .update(forwardDelivery)
      .set({ state: "unknown", attempts: 1, reason: "provider_unknown" })
      .where(eq(forwardDelivery.id, held.id));
    await t.db
      .update(mailExtraction)
      .set({ revision: 999 })
      .where(eq(mailExtraction.id, held.matchingRules[0]!.extractionId!));
    const current = await t.read(held.id);
    const resolved = await resolveUnknownForwardDelivery(t.env, t.box.organizationId, held.id, {
      revision: current.revision,
      outcome: "not_sent",
    });
    assert.equal(resolved.state, "failed");
    await processMailExtractions(t.env);
    await evaluateCategoryForwarding(t.env, t.box.organizationId, arrival.mailId);
    await t.drain(held.id);
    assert.equal(t.calls(), 1);
    assert.deepEqual(t.sent, []);
  } finally {
    await t.dispose();
  }
});

test("a workspace with AI off stops admitted invoice jobs before inference and sends no copy", async () => {
  const t = await setup();
  try {
    await t.db.insert(workspaceAiSetting).values({
      organizationId: t.box.organizationId,
      mailAi: false,
      updatedAt: Date.now(),
    });
    const arrival = await t.deliver();
    assert.equal(t.calls(), 0);
    const [job] = await t.db.select().from(mailExtraction);
    assert.equal(job?.state, "unknown");
    assert.equal(job?.reason, "provider_unavailable");
    assert.ok(arrival.rows.every((row) => row.state === "cancelled"));
    await processMailExtractions(t.env, { jobIds: [job!.id] });
    assert.equal(t.calls(), 0);
    assert.deepEqual(t.sent, []);
  } finally {
    await t.dispose();
  }
});
