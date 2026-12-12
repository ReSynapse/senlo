import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { registerStorageFailureDiagnostics } from "../support/storage-diagnostics.ts";
import {
  enrollFixtureAccountProtection,
  requestWithFixtureActionProof,
} from "../support/account-protection.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  category,
  forwardDelivery,
  forwardDestination,
  forwardRule,
  mail,
  mailbox,
  mailExtraction,
  mailExtractionBudget,
  member,
  session,
} from "../../src/worker/db/schema/index.ts";
import { forwardRuleInput } from "../../src/core/contracts/mail-forwarding.ts";
import { createForwardRule } from "../../src/worker/mail-forwarding.ts";
import { ensureManualExtraction } from "../../src/worker/mail-extraction-jobs.ts";
import {
  getInvoicePreview,
  requestInvoicePreview,
} from "../../src/core/contracts/mail-extraction-preview.ts";
import type { AppBindings } from "../../src/worker/env.ts";

registerStorageFailureDiagnostics();
const condition = {
  comparison: "gt",
  amountMinor: 100000,
  currency: "EUR",
  mode: "review",
} as const;

function capturedResponse(text: string) {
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
    state_text: text,
    answers: {
      invoice_total: { type: "number", value: 1250, guess: 1250, confidence: 0.99, p_null: 0.001 },
      invoice_total_literal: literal("1250.00"),
      invoice_currency_literal: literal("EUR"),
      invoice_total_context: literal("Total due: EUR 1250.00"),
    },
    usage: { input_tokens: 100, output_tokens: 0 },
  };
}

async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("preview-owner@example.test", "PreviewOwner");
    assert.equal((await t.request("/api/mailboxes", { cookie: owner.cookie })).status, 200);
    const db = createDb(t.env.DB),
      [candidateBox] = await db.select().from(mailbox);
    assert.ok(candidateBox?.userId);
    const box = candidateBox;
    const userId = candidateBox.userId,
      now = Date.now(),
      destinationId = crypto.randomUUID();
    const categories = await db
      .select()
      .from(category)
      .where(eq(category.organizationId, box.organizationId));
    const invoices = categories.find((item) => item.name === "Invoices"),
      work = categories.find((item) => item.name === "Work");
    assert.ok(invoices && work);
    await db.insert(forwardDestination).values({
      id: destinationId,
      organizationId: box.organizationId,
      address: "preview@external.example.test",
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
        name: "Preview invoices",
        enabled: true,
        conditions: {},
        invoiceCondition: condition,
      }),
    );
    async function message(edits: Partial<typeof mail.$inferInsert> = {}) {
      const id = crypto.randomUUID();
      await db.insert(mail).values({
        id,
        organizationId: box.organizationId,
        mailboxId: box.id,
        from: "billing@external.example.test",
        to: box.address,
        subject: "Imported invoice",
        text: "Total due: EUR 1250.00",
        receivedAt: "2026-10-26T00:00:00.000Z",
        source: "import",
        ...edits,
      });
      return id;
    }
    const mailId = await message();
    let providerCalls = 0,
      duringProvider = async () => {};
    t.env.AI = {
      async run(model: string, input: { state: unknown }) {
        assert.equal(model, "@cf/cloudflare/clairic");
        assert.equal(typeof input.state, "string");
        providerCalls++;
        await duringProvider();
        return capturedResponse(input.state as string);
      },
    } as NonNullable<AppBindings["AI"]>;
    const path = `/api/mail-forwarding/rules/${rule.id}/preview`;
    function post(
      body: unknown = { revision: rule.revision, mailId },
      cookie = owner.cookie,
      ruleId = rule.id,
    ) {
      return t.request(`/api/mail-forwarding/rules/${ruleId}/preview`, {
        cookie,
        method: "POST",
        body: JSON.stringify(body),
      });
    }
    function get(
      query: { revision?: number; mailId?: string; extractionId?: string } = {},
      cookie = owner.cookie,
      ruleId = rule.id,
    ) {
      const params = new URLSearchParams({
        revision: String(query.revision ?? rule.revision),
        mailId: query.mailId ?? mailId,
      });
      if (query.extractionId) params.set("extractionId", query.extractionId);
      return t.request(`/api/mail-forwarding/rules/${ruleId}/preview?${params}`, { cookie });
    }
    async function readPreview(response: Response, method: "GET" | "POST" = "POST") {
      assert.equal(response.status, 200, await response.clone().text());
      const contract = method === "POST" ? requestInvoicePreview : getInvoicePreview;
      return contract.response.parse(await response.json()).preview;
    }
    async function journals() {
      return {
        jobs: await db.select().from(mailExtraction),
        budgets: await db.select().from(mailExtractionBudget),
        forwarding: await db.select().from(forwardDelivery),
      };
    }
    return {
      ...t,
      db,
      owner,
      box,
      userId,
      invoices,
      work,
      rule,
      mailId,
      path,
      message,
      post,
      get,
      readPreview,
      journals,
      calls: () => providerCalls,
      duringProvider(action: () => Promise<void>) {
        duringProvider = action;
      },
    };
  });
}

test("protected invoice preview requires an exact action proof and recovers ready facts without more inference or budget debt", async () => {
  const t = await setup();
  try {
    let cookie = await t.verifyEmail("preview-owner@example.test", t.owner.cookie);
    t.env.APP_ENV = "staging";
    cookie = await enrollFixtureAccountProtection(t, cookie, "correct-horse-battery");
    const body = JSON.stringify({ revision: t.rule.revision, mailId: t.mailId }),
      before = await t.journals();
    assert.deepEqual(before.jobs, []);
    assert.deepEqual(before.budgets, []);
    assert.equal(t.calls(), 0);

    const denied = await t.request(t.path, { cookie, method: "POST", body });
    assert.equal(denied.status, 403);
    const denial = (await denied.json()) as { error: { code: string } };
    assert.equal(denial.error.code, "action_proof_required");
    assert.equal(t.calls(), 0);
    assert.deepEqual(await t.journals(), before);

    const response = await requestWithFixtureActionProof(t, t.path, {
      cookie,
      method: "POST",
      body,
    });
    const preview = await t.readPreview(response);
    assert.equal(preview.state, "ready");
    assert.equal(preview.outcome, "match");
    assert.equal(preview.ruleId, t.rule.id);
    assert.equal(preview.ruleRevision, t.rule.revision);
    assert.equal(preview.mailId, t.mailId);
    assert.equal(preview.reviewRequired, true);
    assert.ok(preview.extractionId);
    assert.equal(preview.evidence?.binding.mailId, t.mailId);
    assert.equal(preview.evidence?.facts.amountMinor, 125000);
    assert.equal(preview.evidence?.facts.currency, "EUR");
    assert.equal(t.calls(), 1);
    const checkpoint = await t.journals();
    assert.equal(checkpoint.jobs.length, 1);
    assert.equal(checkpoint.jobs[0]!.state, "ready");
    assert.equal(checkpoint.jobs[0]!.attempts, 1);
    assert.equal(checkpoint.budgets.length, 1);
    assert.ok(checkpoint.budgets[0]!.tat > 0);
    assert.deepEqual(checkpoint.forwarding, []);

    const recovered = await t.readPreview(
      await t.get({ extractionId: preview.extractionId }, cookie),
      "GET",
    );
    assert.deepEqual(recovered, preview);
    assert.equal(t.calls(), 1);
    assert.deepEqual(await t.journals(), checkpoint);
    const proofs = await t.env.DB.prepare(
      "SELECT count(*) AS count FROM account_action_proof WHERE method='POST' AND path=?",
    )
      .bind(t.path)
      .first<{ count: number }>();
    assert.equal(proofs?.count, 1, "response and recovery checks cannot mint a second proof");
  } finally {
    await t.dispose();
  }
});

test("POST analyzes an owned saved rule and historical import without creating a forwarding action", async () => {
  const t = await setup();
  try {
    const preview = await t.readPreview(await t.post());
    assert.equal(preview.ruleId, t.rule.id);
    assert.equal(preview.ruleRevision, t.rule.revision);
    assert.equal(preview.mailId, t.mailId);
    assert.equal(preview.state, "ready");
    assert.equal(preview.outcome, "match");
    assert.equal(preview.reviewRequired, true);
    assert.deepEqual(preview.condition, condition);
    assert.ok(preview.extractionId);
    assert.equal(preview.evidence?.facts.amountMinor, 125000);
    assert.equal(preview.evidence?.facts.currency, "EUR");
    assert.equal(t.calls(), 1);
    const state = await t.journals();
    assert.equal(state.jobs.length, 1);
    assert.equal(state.jobs[0]!.manualRequestedBy, t.userId);
    assert.equal(state.jobs[0]!.state, "ready");
    assert.deepEqual(state.forwarding, []);
    const [retained] = await t.db.select().from(mail).where(eq(mail.id, t.mailId));
    assert.equal(retained?.source, "import");
    assert.equal(retained?.text, "Total due: EUR 1250.00");
    assert.equal("raw" in preview, false);
    assert.equal("manualRequestedBy" in preview, false);
    assert.equal("guess" in preview.evidence!.facts, false);
  } finally {
    await t.dispose();
  }
});

test("GET recovery is read-only before and after analysis and never admits or dispatches inference", async () => {
  const t = await setup();
  try {
    const empty = await t.journals();
    const missing = await t.readPreview(await t.get(), "GET");
    assert.equal(missing.outcome, "unknown");
    assert.equal(missing.reason, "missing_evidence");
    assert.equal(missing.extractionId, null);
    assert.deepEqual(await t.journals(), empty);
    assert.equal(t.calls(), 0);
    const generated = await t.readPreview(await t.post());
    const checkpoint = await t.journals();
    const exact = await t.readPreview(
      await t.get({ extractionId: generated.extractionId! }),
      "GET",
    );
    assert.deepEqual(exact, generated);
    assert.deepEqual(await t.journals(), checkpoint);
    assert.equal(t.calls(), 1);
    const recoveredWithoutId = await t.readPreview(await t.get(), "GET");
    assert.deepEqual(recoveredWithoutId, generated);
    assert.deepEqual(await t.journals(), checkpoint);
    assert.equal(t.calls(), 1);
  } finally {
    await t.dispose();
  }
});

test("preview requires authentication, valid input, current revision, received mail and an administrator", async () => {
  const t = await setup();
  try {
    assert.equal((await t.post(undefined, "")).status, 401);
    assert.equal((await t.get({}, "")).status, 401);
    assert.equal((await t.post({ revision: -1, mailId: t.mailId })).status, 422);
    assert.equal((await t.post({ revision: 0, mailId: "" })).status, 422);
    assert.equal(
      (await t.post({ revision: 0, mailId: t.mailId, invoiceCondition: { mode: "automatic" } }))
        .status,
      200,
    );
    // Unknown request properties are not condition authority; the saved review rule wins.
    assert.deepEqual((await t.readPreview(await t.get(), "GET")).condition, condition);
    const draftId = await t.message({ originFolder: "drafts", folder: "drafts" });
    assert.equal((await t.post({ revision: 0, mailId: draftId })).status, 422);
    await t.db.update(forwardRule).set({ revision: 1 }).where(eq(forwardRule.id, t.rule.id));
    assert.equal((await t.post()).status, 409);
    assert.equal((await t.get()).status, 409);
    await t.db
      .update(forwardRule)
      .set({ invoiceCondition: null })
      .where(eq(forwardRule.id, t.rule.id));
    assert.equal((await t.post({ revision: 1, mailId: t.mailId })).status, 422);
    await t.db
      .update(member)
      .set({ role: "member" })
      .where(and(eq(member.organizationId, t.box.organizationId), eq(member.userId, t.userId)));
    assert.equal((await t.post({ revision: 1, mailId: t.mailId })).status, 403);
    assert.equal((await t.get({ revision: 1 })).status, 403);
    assert.equal(t.calls(), 1);
    assert.deepEqual((await t.journals()).forwarding, []);
  } finally {
    await t.dispose();
  }
});

test("foreign rule, mail and extraction IDs remain private and cannot dispatch analysis", async () => {
  const t = await setup();
  try {
    const other = await t.signUp("preview-foreign@example.test", "ForeignPreview");
    assert.equal((await t.request("/api/mailboxes", { cookie: other.cookie })).status, 200);
    const boxes = await t.db.select().from(mailbox),
      foreign = boxes.find((item) => item.organizationId !== t.box.organizationId);
    assert.ok(foreign?.userId);
    const foreignMail = await t.message({
      organizationId: foreign.organizationId,
      mailboxId: foreign.id,
      to: foreign.address,
    });
    const admitted = await ensureManualExtraction(
      t.env,
      foreign.organizationId,
      foreign.userId,
      foreignMail,
    );
    assert.equal(admitted.state, "ready");
    if (admitted.state !== "ready") return;
    assert.equal((await t.post(undefined, other.cookie)).status, 404);
    assert.equal((await t.get({}, other.cookie)).status, 404);
    assert.equal((await t.post({ revision: 0, mailId: foreignMail })).status, 404);
    assert.equal((await t.get({ mailId: foreignMail })).status, 404);
    assert.equal((await t.get({ extractionId: admitted.job.id })).status, 404);
    const beforeForeign = await t.journals();
    for (const extractionId of [admitted.job.id, "missing-extraction"]) {
      assert.equal(
        (await t.post({ revision: t.rule.revision, mailId: t.mailId, extractionId })).status,
        404,
      );
      assert.deepEqual(await t.journals(), beforeForeign);
    }
    const another = await t.message();
    const ownWrongMail = await ensureManualExtraction(
      t.env,
      t.box.organizationId,
      t.userId,
      another,
    );
    assert.equal(ownWrongMail.state, "ready");
    if (ownWrongMail.state !== "ready") return;
    assert.equal((await t.get({ extractionId: ownWrongMail.job.id })).status, 404);
    const beforeWrongMail = await t.journals();
    assert.equal(
      (
        await t.post({
          revision: t.rule.revision,
          mailId: t.mailId,
          extractionId: ownWrongMail.job.id,
        })
      ).status,
      404,
    );
    assert.deepEqual(await t.journals(), beforeWrongMail);
    assert.equal(t.calls(), 0);
    assert.deepEqual((await t.journals()).forwarding, []);
  } finally {
    await t.dispose();
  }
});

test("preview applies the category and invoice comparisons from the same saved rule", async () => {
  const t = await setup();
  try {
    await t.db
      .update(forwardRule)
      .set({ categoryId: t.invoices.id })
      .where(eq(forwardRule.id, t.rule.id));
    await t.db
      .update(mail)
      .set({ categoryId: t.work.id, classificationModel: "clef-flash", confidence: 99 })
      .where(eq(mail.id, t.mailId));
    const categoryMismatch = await t.readPreview(await t.post());
    assert.equal(categoryMismatch.state, "ready");
    assert.equal(categoryMismatch.outcome, "no_match");
    assert.equal(categoryMismatch.evidence?.facts.amountMinor, 125000);
    await t.db.update(mail).set({ categoryId: t.invoices.id }).where(eq(mail.id, t.mailId));
    assert.equal((await t.readPreview(await t.get(), "GET")).outcome, "match");
    await t.db.update(mail).set({ classificationModel: null }).where(eq(mail.id, t.mailId));
    const manual = await t.readPreview(await t.get(), "GET");
    assert.equal(manual.outcome, "unknown");
    assert.equal(manual.reason, "classification_changed");
    await t.db.update(mail).set({ classificationModel: "clef-flash" }).where(eq(mail.id, t.mailId));
    await t.db
      .update(forwardRule)
      .set({ revision: 1, invoiceCondition: { ...condition, comparison: "lt" } })
      .where(eq(forwardRule.id, t.rule.id));
    const factsMismatch = await t.readPreview(await t.get({ revision: 1 }), "GET");
    assert.equal(factsMismatch.outcome, "no_match");
    assert.equal(factsMismatch.ruleRevision, 1);
    assert.equal(t.calls(), 1);
    assert.deepEqual((await t.journals()).forwarding, []);
  } finally {
    await t.dispose();
  }
});

test("a rule revision changed during awaited provider work cannot receive the old preview", async () => {
  const t = await setup();
  try {
    t.duringProvider(async () => {
      await t.db
        .update(forwardRule)
        .set({ revision: 1, invoiceCondition: { ...condition, amountMinor: 200000 } })
        .where(eq(forwardRule.id, t.rule.id));
    });
    const response = await t.post();
    assert.equal(response.status, 409);
    assert.equal(t.calls(), 1);
    assert.deepEqual((await t.journals()).forwarding, []);
  } finally {
    await t.dispose();
  }
});

for (const revoked of ["session", "admin"] as const)
  test(`private preview is refused when ${revoked} authority is lost during awaited provider work`, async () => {
    const t = await setup();
    try {
      const [captured] = await t.db
        .select()
        .from(session)
        .where(
          and(eq(session.userId, t.userId), eq(session.activeOrganizationId, t.box.organizationId)),
        );
      assert.ok(captured);
      t.duringProvider(async () => {
        if (revoked === "session") await t.db.delete(session).where(eq(session.id, captured.id));
        else
          await t.db
            .update(member)
            .set({ role: "member" })
            .where(
              and(eq(member.organizationId, t.box.organizationId), eq(member.userId, t.userId)),
            );
      });
      const response = await t.post();
      assert.equal(response.status, 403);
      const result = (await response.json()) as { error: { code: string } };
      assert.equal(result.error.code, "account_protection_required");
      assert.equal(t.calls(), 1);
      assert.doesNotMatch(JSON.stringify(result), /1250|Total due|contentSha256|evidence/);
      assert.deepEqual((await t.journals()).forwarding, []);
    } finally {
      await t.dispose();
    }
  });

test("resuming a known pending preview refuses changed source before any new admission or inference", async () => {
  const t = await setup();
  try {
    const admitted = await ensureManualExtraction(t.env, t.box.organizationId, t.userId, t.mailId);
    assert.equal(admitted.state, "ready");
    if (admitted.state !== "ready") throw new Error("Expected an owned pending extraction.");
    const pending = await t.readPreview(await t.get({ extractionId: admitted.job.id }), "GET");
    assert.equal(pending.state, "pending");
    await t.db.update(mail).set({ text: "Total due: EUR 1300.00" }).where(eq(mail.id, t.mailId));
    const before = await t.journals();
    const response = await t.post({
      revision: t.rule.revision,
      mailId: t.mailId,
      extractionId: pending.extractionId,
    });
    assert.equal(response.status, 409);
    assert.equal(t.calls(), 0);
    assert.deepEqual(
      await t.journals(),
      before,
      "a stale known binding cannot create a new job, refresh interest or charge debt",
    );
    assert.equal(before.jobs.length, 1);
    assert.equal(before.jobs[0]!.state, "pending");
  } finally {
    await t.dispose();
  }
});
