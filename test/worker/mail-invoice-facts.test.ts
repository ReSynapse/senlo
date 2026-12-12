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
  mailbox,
  mail,
  mailExtraction,
  mailExtractionBudget,
  forwardDelivery,
  member,
  user,
  forwardDestination,
} from "../../src/worker/db/schema/index.ts";
import {
  getMailInvoiceFacts,
  requestMailInvoiceFacts,
  type MailInvoiceFacts,
} from "../../src/core/contracts/mail-invoice-facts.ts";
import { forwardRuleInput } from "../../src/core/contracts/mail-forwarding.ts";
import { createForwardRule } from "../../src/worker/mail-forwarding.ts";
import { ensureManualExtraction } from "../../src/worker/mail-extraction-jobs.ts";
import type { AppBindings } from "../../src/worker/env.ts";

registerStorageFailureDiagnostics();
function captured(text: string, confidence = 0.99) {
  const literal = (value: string) => {
    const start = text.indexOf(value);
    assert.ok(start >= 0);
    return { type: "text", value, span: [start, start + value.length], confidence, p_null: 0.001 };
  };
  return {
    model: "clairic",
    truncated: false,
    state_text: text,
    answers: {
      invoice_total: { type: "number", value: 1250, confidence, p_null: 0.001 },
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
    const owner = await t.signUp("facts-owner@example.test");
    assert.equal((await t.request("/api/mailboxes", { cookie: owner.cookie })).status, 200);
    const cookie = await t.verifyEmail("facts-owner@example.test", owner.cookie),
      db = createDb(t.env.DB);
    assert.equal((await t.request("/api/mailboxes", { cookie })).status, 200);
    const [box] = await db.select().from(mailbox);
    assert.ok(box?.userId);
    const userId = box.userId,
      ownedBox = box;
    let calls = 0,
      confidence = 0.99,
      during = async () => {};
    t.env.AI = {
      async run(model: string, input: { state: unknown }) {
        assert.equal(model, "@cf/cloudflare/clairic");
        assert.equal(typeof input.state, "string");
        calls++;
        await during();
        return captured(input.state as string, confidence);
      },
    } as NonNullable<AppBindings["AI"]>;
    async function message(edits: Partial<typeof mail.$inferInsert> = {}) {
      const id = crypto.randomUUID();
      await db.insert(mail).values({
        id,
        organizationId: ownedBox.organizationId,
        mailboxId: ownedBox.id,
        from: "billing@external.example.test",
        to: ownedBox.address,
        subject: "Imported invoice",
        text: "Total due: EUR 1250.00",
        receivedAt: "2026-10-26T00:00:00.000Z",
        source: "import",
        ...edits,
      });
      return id;
    }
    const mailId = await message(),
      path = `/api/mail/${mailId}/invoice-facts`;
    function post(body: unknown = {}, currentCookie = cookie, id = mailId) {
      return t.request(`/api/mail/${id}/invoice-facts`, {
        cookie: currentCookie,
        method: "POST",
        body: JSON.stringify(body),
      });
    }
    function get(extractionId?: string, currentCookie = cookie, id = mailId) {
      return t.request(
        `/api/mail/${id}/invoice-facts${extractionId ? `?extractionId=${encodeURIComponent(extractionId)}` : ""}`,
        { cookie: currentCookie },
      );
    }
    async function facts(
      response: Response,
      method: "GET" | "POST" = "POST",
    ): Promise<MailInvoiceFacts> {
      assert.equal(response.status, 200, await response.clone().text());
      return (method === "POST" ? requestMailInvoiceFacts : getMailInvoiceFacts).response.parse(
        await response.json(),
      ).facts;
    }
    async function journals() {
      return {
        jobs: await db.select().from(mailExtraction),
        debt: await db.select().from(mailExtractionBudget),
        actions: await db.select().from(forwardDelivery),
      };
    }
    return {
      ...t,
      db,
      box,
      userId,
      cookie,
      mailId,
      path,
      message,
      post,
      get,
      facts,
      journals,
      calls: () => calls,
      confidence(value: number) {
        confidence = value;
      },
      during(action: () => Promise<void>) {
        during = action;
      },
    };
  });
}

test("neutral facts GET is pure, POST analyzes historical mail without actions, and ready reads/reuse spend no extra inference", async () => {
  const t = await setup();
  try {
    const empty = await t.journals(),
      missing = await t.facts(await t.get(), "GET");
    assert.equal(missing.state, "unknown");
    assert.equal(missing.reason, "missing_evidence");
    assert.equal(missing.extractionId, null);
    assert.equal(missing.revision, null);
    assert.deepEqual(await t.journals(), empty);
    assert.equal(t.calls(), 0);
    const ready = await t.facts(await t.post());
    assert.equal(ready.mailId, t.mailId);
    assert.equal(ready.state, "ready");
    assert.equal(ready.reason, null);
    assert.ok(ready.extractionId);
    assert.ok(ready.revision !== null);
    assert.equal(ready.evidence?.facts.amountMinor, 125000);
    assert.equal(ready.evidence?.facts.currency, "EUR");
    assert.equal(ready.reviewRequired, true);
    assert.equal(t.calls(), 1);
    const saved = await t.journals();
    assert.equal(saved.jobs.length, 1);
    assert.deepEqual(saved.actions, []);
    assert.deepEqual(await t.facts(await t.get(ready.extractionId), "GET"), ready);
    assert.deepEqual(await t.journals(), saved);
    assert.deepEqual(await t.facts(await t.post({ extractionId: ready.extractionId })), ready);
    assert.equal(t.calls(), 1);
    assert.deepEqual((await t.journals()).debt, saved.debt);
    assert.deepEqual((await t.journals()).actions, []);
  } finally {
    await t.dispose();
  }
});

test("neutral facts requires current verified administrator, authentication and bounded input", async () => {
  const t = await setup();
  try {
    assert.equal((await t.post({}, "")).status, 401);
    assert.equal((await t.get(undefined, "")).status, 401);
    assert.equal((await t.post({ extractionId: "" })).status, 422);
    assert.equal((await t.post({ extractionId: "x".repeat(65) })).status, 422);
    assert.equal((await t.request(`${t.path}?extractionId=`, { cookie: t.cookie })).status, 422);
    const draft = await t.message({ folder: "drafts", originFolder: "drafts" });
    assert.equal((await t.post({}, t.cookie, draft)).status, 422);
    assert.equal((await t.get(undefined, t.cookie, draft)).status, 422);
    const before = await t.journals();
    await t.db.update(user).set({ emailVerified: false }).where(eq(user.id, t.userId));
    assert.equal((await t.post()).status, 403);
    assert.equal((await t.get()).status, 403);
    await t.db.update(user).set({ emailVerified: true }).where(eq(user.id, t.userId));
    await t.db
      .update(member)
      .set({ role: "member" })
      .where(and(eq(member.userId, t.userId), eq(member.organizationId, t.box.organizationId)));
    assert.equal((await t.post()).status, 403);
    assert.equal((await t.get()).status, 403);
    assert.deepEqual(await t.journals(), before);
    assert.equal(t.calls(), 0);
  } finally {
    await t.dispose();
  }
});

test("neutral facts keeps foreign mail and job IDs private before admission", async () => {
  const t = await setup();
  try {
    const foreign = await t.signUp("facts-foreign@example.test");
    assert.equal((await t.request("/api/mailboxes", { cookie: foreign.cookie })).status, 200);
    const foreignCookie = await t.verifyEmail("facts-foreign@example.test", foreign.cookie);
    assert.equal((await t.request("/api/mailboxes", { cookie: foreignCookie })).status, 200);
    const foreignBox = (await t.db.select().from(mailbox)).find(
      (row) => row.organizationId !== t.box.organizationId,
    );
    assert.ok(foreignBox?.userId);
    const foreignMail = await t.message({
      organizationId: foreignBox.organizationId,
      mailboxId: foreignBox.id,
      to: foreignBox.address,
    });
    const foreignJob = await ensureManualExtraction(
      t.env,
      foreignBox.organizationId,
      foreignBox.userId,
      foreignMail,
    );
    assert.equal(foreignJob.state, "ready");
    if (foreignJob.state !== "ready") throw new Error("Expected foreign owned fixture.");
    const ownOther = await t.message(),
      otherJob = await ensureManualExtraction(t.env, t.box.organizationId, t.userId, ownOther);
    assert.equal(otherJob.state, "ready");
    if (otherJob.state !== "ready") throw new Error("Expected alternate owned fixture.");
    const before = await t.journals();
    for (const id of [foreignJob.job.id, otherJob.job.id, "missing-job"]) {
      assert.equal((await t.post({ extractionId: id })).status, 404);
      assert.equal((await t.get(id)).status, 404);
    }
    assert.equal((await t.post({}, t.cookie, foreignMail)).status, 404);
    assert.equal((await t.get(undefined, t.cookie, foreignMail)).status, 404);
    assert.equal((await t.post({}, foreignCookie)).status, 404);
    assert.deepEqual(await t.journals(), before);
    assert.equal(t.calls(), 0);
  } finally {
    await t.dispose();
  }
});

test("neutral protected POST requires its exact action proof and GET recovery adds no proof, debt or AI", async () => {
  const t = await setup();
  try {
    t.env.APP_ENV = "staging";
    const cookie = await enrollFixtureAccountProtection(t, t.cookie, "correct-horse-battery"),
      before = await t.journals();
    const missing = await t.post({}, cookie);
    assert.equal(missing.status, 403);
    assert.equal(
      ((await missing.json()) as { error: { code: string } }).error.code,
      "action_proof_required",
    );
    assert.deepEqual(await t.journals(), before);
    assert.equal(t.calls(), 0);
    const ready = await t.facts(
      await requestWithFixtureActionProof(t, t.path, { cookie, method: "POST", body: "{}" }),
    );
    assert.equal(ready.state, "ready");
    assert.ok(ready.extractionId);
    assert.equal(t.calls(), 1);
    const saved = await t.journals();
    assert.deepEqual(await t.facts(await t.get(ready.extractionId, cookie), "GET"), ready);
    assert.deepEqual(await t.journals(), saved);
    assert.equal(t.calls(), 1);
    const proof = await t.env.DB.prepare(
      "SELECT count(*) AS count FROM account_action_proof WHERE path=? AND method='POST'",
    )
      .bind(t.path)
      .first<{ count: number }>();
    assert.equal(proof?.count, 1);
  } finally {
    await t.dispose();
  }
});

for (const protectedAccount of [false, true])
  test(`neutral ${protectedAccount ? "protected" : "local unprotected"} POST admits no cost or AI after verification changes at the charge batch`, async () => {
    const t = await setup(),
      originalDB = t.env.DB;
    try {
      let cookie = t.cookie;
      if (protectedAccount) {
        t.env.APP_ENV = "staging";
        cookie = await enrollFixtureAccountProtection(t, cookie, "correct-horse-battery");
      }
      const admitted = await ensureManualExtraction(
        t.env,
        t.box.organizationId,
        t.userId,
        t.mailId,
      );
      assert.equal(admitted.state, "ready");
      if (admitted.state !== "ready") throw new Error("Expected owned pending extraction.");
      const before = await t.journals();
      assert.equal(before.jobs.length, 1);
      assert.equal(before.jobs[0]!.attempts, 0);
      assert.equal(before.debt[0]!.tat, 0);
      let chargePrepared = false,
        flips = 0,
        entryChecks = 0,
        chargeGuards = 0;
      t.env.DB = new Proxy(originalDB, {
        get(target, property) {
          if (property === "prepare")
            return (statement: string) => {
              if (statement.includes("SELECT 1 AS verified FROM user")) entryChecks++;
              if (/UPDATE mail_extraction_budget AS b SET tat=/i.test(statement))
                chargePrepared = true;
              if (chargePrepared && statement.includes("INSERT INTO batch_guard")) chargeGuards++;
              return target.prepare(statement);
            };
          if (property === "batch")
            return async (statements: D1PreparedStatement[]) => {
              if (chargePrepared && flips === 0) {
                const current = await originalDB
                  .prepare("SELECT email_verified AS verified FROM user WHERE id=?")
                  .bind(t.userId)
                  .first<{ verified: number }>();
                assert.equal(current?.verified, 1, "entry and all cost prechecks saw verification");
                flips++;
                // The request already built its charge/claim and transaction
                // guard. Revoke verification before that actual batch executes.
                await t.db.update(user).set({ emailVerified: false }).where(eq(user.id, t.userId));
              }
              return target.batch(statements);
            };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const input = { extractionId: admitted.job.id },
        response = protectedAccount
          ? await requestWithFixtureActionProof(t, t.path, {
              cookie,
              method: "POST",
              body: JSON.stringify(input),
            })
          : await t.post(input, cookie);
      assert.equal(response.status, 403);
      const body = await response.text();
      assert.ok(!body.includes("125000") && !body.includes("Total due"));
      assert.equal(flips, 1, "the test reached the prepared cost batch before revocation");
      assert.ok(entryChecks >= 1);
      assert.ok(chargeGuards >= 1, "the cost batch carries the composed request guard");
      assert.equal(t.calls(), 0);
      const after = await t.journals();
      assert.deepEqual(after.debt, before.debt, "the denied transaction cannot charge inference");
      assert.deepEqual(after.actions, []);
      assert.equal(after.jobs.length, 1);
      assert.equal(after.jobs[0]!.id, admitted.job.id);
      assert.equal(after.jobs[0]!.state, "pending");
      assert.equal(after.jobs[0]!.attempts, 0);
      assert.equal(after.jobs[0]!.evidence, null);
    } finally {
      t.env.DB = originalDB;
      await t.dispose();
    }
  });

test("low-confidence stored facts remain nonusable and never trigger another inference", async () => {
  const t = await setup();
  try {
    t.confidence(0.5);
    const unknown = await t.facts(await t.post());
    assert.equal(unknown.state, "unknown");
    assert.equal(unknown.reason, "low_confidence");
    assert.equal(unknown.evidence, null);
    assert.ok(unknown.extractionId);
    const before = await t.journals();
    assert.equal(
      before.jobs[0]!.state,
      "ready",
      "decoder readiness is distinct from useful review facts",
    );
    assert.deepEqual(await t.facts(await t.get(unknown.extractionId), "GET"), unknown);
    assert.deepEqual(await t.journals(), before);
    assert.deepEqual(await t.facts(await t.post({ extractionId: unknown.extractionId })), unknown);
    assert.equal(t.calls(), 1);
    assert.deepEqual((await t.journals()).debt, before.debt);
  } finally {
    await t.dispose();
  }
});

test("stale, malformed and changed-source facts expose no useful evidence and GET never repairs them", async () => {
  const t = await setup();
  try {
    const ready = await t.facts(await t.post());
    assert.ok(ready.evidence && ready.extractionId);
    for (const [evidence, expected] of [
      [
        {
          ...ready.evidence,
          binding: { ...ready.evidence.binding, contentSha256: "a".repeat(64) },
        },
        "stale_evidence",
      ],
      [
        { ...ready.evidence, facts: { ...ready.evidence.facts, amountMinor: 130000 } },
        "invalid_evidence",
      ],
    ] as const) {
      await t.db
        .update(mailExtraction)
        .set({ evidence })
        .where(eq(mailExtraction.id, ready.extractionId));
      const before = await t.journals(),
        result = await t.facts(await t.get(ready.extractionId), "GET");
      assert.equal(result.state, "unknown");
      assert.equal(result.reason, expected);
      assert.equal(result.evidence, null);
      assert.deepEqual(await t.journals(), before);
    }
    await t.db.update(mail).set({ text: "Total due: EUR 1300.00" }).where(eq(mail.id, t.mailId));
    const before = await t.journals(),
      changed = await t.facts(await t.get(ready.extractionId), "GET");
    assert.equal(changed.reason, "source_changed");
    assert.equal(changed.evidence, null);
    assert.equal((await t.post({ extractionId: ready.extractionId })).status, 409);
    assert.deepEqual(await t.journals(), before);
    assert.equal(t.calls(), 1);
  } finally {
    await t.dispose();
  }
});

test("neutral GET and POST reuse exact ready facts created by a prior forwarding-rule preview", async () => {
  const t = await setup();
  try {
    const now = Date.now(),
      destinationId = crypto.randomUUID();
    await t.db.insert(forwardDestination).values({
      id: destinationId,
      organizationId: t.box.organizationId,
      address: "review@external.example.test",
      state: "verified",
      revision: 0,
      expiresAt: now,
      sentAt: now,
      verifiedAt: now,
      createdAt: now,
    });
    const rule = await createForwardRule(
      t.env,
      t.box.organizationId,
      forwardRuleInput.parse({
        id: crypto.randomUUID(),
        mailboxId: t.box.id,
        destinationId,
        name: "Existing invoice preview",
        conditions: {},
        enabled: true,
        invoiceCondition: {
          comparison: "gt",
          amountMinor: 100000,
          currency: "EUR",
          mode: "review",
        },
      }),
    );
    const previewResponse = await t.request(`/api/mail-forwarding/rules/${rule.id}/preview`, {
      cookie: t.cookie,
      method: "POST",
      body: JSON.stringify({ revision: rule.revision, mailId: t.mailId }),
    });
    assert.equal(previewResponse.status, 200);
    const preview = (await previewResponse.json()) as { preview: { extractionId: string } };
    const before = await t.journals(),
      ready = await t.facts(await t.get(preview.preview.extractionId), "GET");
    assert.equal(ready.state, "ready");
    assert.equal(ready.extractionId, preview.preview.extractionId);
    assert.equal(ready.revision, before.jobs[0]!.revision);
    assert.deepEqual(await t.journals(), before);
    assert.equal(
      (await t.facts(await t.post({ extractionId: ready.extractionId }))).state,
      "ready",
    );
    assert.equal(t.calls(), 1);
    assert.deepEqual((await t.journals()).debt, before.debt);
    assert.deepEqual((await t.journals()).actions, []);
  } finally {
    await t.dispose();
  }
});

for (const revoked of ["admin"] as const) {
  test(`neutral facts publishes no private result after ${revoked} changes during inference`, async () => {
    const t = await setup();
    try {
      t.env.APP_ENV = "staging";
      const cookie = await enrollFixtureAccountProtection(t, t.cookie, "correct-horse-battery");
      t.during(async () => {
        await t.db.update(member).set({ role: "member" }).where(eq(member.userId, t.userId));
      });
      const response = await requestWithFixtureActionProof(t, t.path, {
        cookie,
        method: "POST",
        body: "{}",
      });
      assert.equal(response.status, 403);
      const body = await response.text();
      assert.ok(!body.includes("125000") && !body.includes("Total due"));
      assert.equal(t.calls(), 1);
      assert.deepEqual((await t.journals()).actions, []);
      assert.equal((await t.journals()).jobs[0]!.evidence, null);
    } finally {
      await t.dispose();
    }
  });
}

test("neutral pending recovery reads without effects and only an explicit POST resumes its known binding", async () => {
  const t = await setup();
  try {
    const admitted = await ensureManualExtraction(t.env, t.box.organizationId, t.userId, t.mailId);
    assert.equal(admitted.state, "ready");
    if (admitted.state !== "ready") throw new Error("Expected admitted owned source.");
    const before = await t.journals();
    const pending = await t.facts(await t.get(admitted.job.id), "GET");
    assert.equal(pending.state, "pending");
    assert.equal(pending.extractionId, admitted.job.id);
    assert.equal(pending.revision, 0);
    assert.equal(pending.evidence, null);
    assert.deepEqual(await t.journals(), before);
    assert.equal(t.calls(), 0);
    const ready = await t.facts(await t.post({ extractionId: pending.extractionId }));
    assert.equal(ready.state, "ready");
    assert.equal(ready.extractionId, pending.extractionId);
    assert.equal(t.calls(), 1);
    assert.equal((await t.journals()).jobs.length, 1);
    assert.deepEqual((await t.journals()).actions, []);
  } finally {
    await t.dispose();
  }
});

test("ready facts with a changed stored extraction profile are not useful and GET never infers replacements", async () => {
  const t = await setup();
  try {
    const ready = await t.facts(await t.post());
    assert.ok(ready.extractionId);
    await t.db
      .update(mailExtraction)
      .set({ adapterRevision: "unreviewed-adapter" })
      .where(eq(mailExtraction.id, ready.extractionId));
    const before = await t.journals(),
      result = await t.facts(await t.get(ready.extractionId), "GET");
    assert.equal(result.state, "unknown");
    assert.equal(result.reason, "stale_evidence");
    assert.equal(result.evidence, null);
    assert.deepEqual(await t.journals(), before);
    assert.equal(t.calls(), 1);
  } finally {
    await t.dispose();
  }
});
