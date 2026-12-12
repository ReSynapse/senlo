import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  mail,
  mailbox,
  mailExtraction,
  mailExtractionBudget,
  member,
  user,
} from "../../src/worker/db/schema/index.ts";
import { capturedNextSteps, nextStepCases } from "../support/mail-next-steps.ts";
import {
  getMailNextSteps,
  requestMailNextSteps,
} from "../../src/core/contracts/mail-next-steps.ts";
import { sensitiveSecurityRequest } from "../../src/worker/account-security-guard.ts";
import {
  extractionSource,
  processMailExtractions,
  EXTRACTION_BUDGET_INTERVAL_MS,
  EXTRACTION_BUDGET_BURST,
} from "../../src/worker/mail-extraction-jobs.ts";
import {
  enrollFixtureAccountProtection,
  requestWithFixtureActionProof,
} from "../support/account-protection.ts";
import type { AppBindings } from "../../src/worker/env.ts";

async function fixture() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const email = `next-steps-${crypto.randomUUID()}@example.test`;
    const signed = await t.signUp(email);
    const cookie = await t.verifyEmail(email, signed.cookie);
    await t.request("/api/mailboxes", { cookie });
    const db = createDb(t.env.DB),
      [found] = await db.select().from(mailbox);
    assert.ok(found);
    const box = found;
    const [owner] = await db
      .select()
      .from(member)
      .where(eq(member.organizationId, box.organizationId));
    assert.ok(owner);
    const userId = owner.userId;
    const sample = nextStepCases[6],
      id = crypto.randomUUID();
    await db.insert(mail).values({
      id,
      organizationId: box.organizationId,
      mailboxId: box.id,
      from: "sender@example.test",
      to: box.address,
      subject: "Review",
      text: sample.text,
      source: "import",
      receivedAt: "2026-10-29T10:00:00.000Z",
    });
    let calls = 0,
      fail = false,
      after: (() => Promise<unknown>) | null = null;
    t.env.AI = {
      async run(model: string, input: { state: unknown; fields?: Record<string, unknown> }) {
        assert.equal(model, "@cf/cloudflare/clairic");
        assert.equal(typeof input.state, "string");
        assert.ok(input.fields?.taskIntent);
        calls++;
        if (after) await after();
        if (fail) throw Error("PRIVATE-PROVIDER-PAYLOAD");
        return capturedNextSteps(String(input.state), {
          task: sample.task,
          event: sample.event,
          primary: sample.task,
        });
      },
    } as NonNullable<AppBindings["AI"]>;
    const read = (mailId = id, extractionId?: string, sessionCookie = cookie) =>
      t.request(
        `/api/mail/${mailId}/next-steps${extractionId ? `?extractionId=${extractionId}` : ""}`,
        { cookie: sessionCookie },
      );
    const analyze = (mailId = id, body: unknown = {}) =>
      t.request(`/api/mail/${mailId}/next-steps`, {
        cookie,
        method: "POST",
        body: JSON.stringify(body),
      });
    return {
      ...t,
      cookie,
      db,
      box,
      id,
      userId,
      read,
      analyze,
      calls: () => calls,
      fail: () => {
        fail = true;
      },
      after: (fn: () => Promise<unknown>) => {
        after = fn;
      },
    };
  });
}
test("intent analysis is explicit, separate from old details and deduplicated without any work creation", async (ctx) => {
  const t = await fixture();
  ctx.after(t.dispose);
  const initial = getMailNextSteps.response.parse(await (await t.read()).json()).facts;
  assert.equal(initial.reason, "missing_evidence");
  assert.equal(t.calls(), 0);
  const response = await t.analyze();
  assert.equal(response.status, 200, await response.clone().text());
  const first = requestMailNextSteps.response.parse(await response.json()).facts;
  assert.equal(first.state, "ready");
  assert.ok(first.evidence?.intents.taskIntent);
  assert.equal(t.calls(), 1);
  const repeated = requestMailNextSteps.response.parse(await (await t.analyze()).json()).facts;
  assert.deepEqual(repeated, first);
  assert.equal(t.calls(), 1);
  const old = await t.request(`/api/mail/${t.id}/details`, { cookie: t.cookie });
  assert.equal(
    ((await old.json()) as { facts: { reason: string } }).facts.reason,
    "missing_evidence",
  );
  assert.equal(
    (
      await t.request(`/api/mail/${t.id}/details?extractionId=${first.extractionId}`, {
        cookie: t.cookie,
      })
    ).status,
    404,
  );
  assert.equal((await t.db.select().from(mailExtraction)).length, 1);
  for (const table of ["forward_delivery", "notion_task", "mail_send_attempt", "calendar_event"])
    assert.equal(
      await t.env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n"),
      0,
    );
  assert.equal(t.outbox.filter((item) => item.template === "user-message").length, 0);
  const budget = await t.db.select().from(mailExtractionBudget);
  assert.equal(budget.length, 1);
});
test("next-step routes preserve verified admin ownership and validate the request contract", async (ctx) => {
  const t = await fixture();
  ctx.after(t.dispose);
  assert.equal((await t.request(`/api/mail/${t.id}/next-steps`)).status, 401);
  assert.equal((await t.analyze(t.id, { extractionId: "" })).status, 422);
  const otherEmail = `foreign-${crypto.randomUUID()}@example.test`,
    other = await t.signUp(otherEmail);
  const otherCookie = await t.verifyEmail(otherEmail, other.cookie);
  assert.equal((await t.read(t.id, undefined, otherCookie)).status, 404);
  await t.db.update(member).set({ role: "member" }).where(eq(member.userId, t.userId));
  assert.equal((await t.read()).status, 403);
  assert.equal((await t.analyze()).status, 403);
  assert.equal(t.calls(), 0);
  await t.db.update(member).set({ role: "owner" }).where(eq(member.userId, t.userId));
  await t.db.update(user).set({ emailVerified: false }).where(eq(user.id, t.userId));
  assert.equal((await t.analyze()).status, 403);
  assert.equal(t.calls(), 0);
});
test("protected next-step POST requires an exact action proof while recovery GET stays read-only", async (ctx) => {
  const t = await fixture();
  ctx.after(t.dispose);
  const protectedCookie = await enrollFixtureAccountProtection(
    t,
    t.cookie,
    "correct-horse-battery",
  );
  const path = `/api/mail/${t.id}/next-steps`;
  assert.equal(sensitiveSecurityRequest("POST", path), true);
  assert.equal(sensitiveSecurityRequest("GET", path), false);
  assert.equal(
    (await t.request(path, { cookie: protectedCookie, method: "POST", body: "{}" })).status,
    403,
  );
  assert.equal(t.calls(), 0);
  const response = await requestWithFixtureActionProof(t, path, {
    cookie: protectedCookie,
    method: "POST",
    body: "{}",
  });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(t.calls(), 1);
  const read = await t.request(path, { cookie: protectedCookie });
  assert.equal(read.status, 200);
  assert.equal(t.calls(), 1);
});
test("source edits and verification revocation cannot publish a late intent interpretation", async () => {
  for (const change of ["source", "verification"]) {
    const t = await fixture();
    try {
      t.after(() =>
        change === "source"
          ? t.db
              .update(mail)
              .set({ text: "The source changed after admission." })
              .where(eq(mail.id, t.id))
          : t.db.update(user).set({ emailVerified: false }).where(eq(user.id, t.userId)),
      );
      const response = await t.analyze();
      assert.equal(t.calls(), 1);
      if (change === "verification") assert.equal(response.status, 403);
      else
        assert.equal(
          requestMailNextSteps.response.parse(await response.json()).facts.state,
          "unknown",
        );
      const [job] = await t.db.select().from(mailExtraction);
      assert.ok(job);
      assert.notEqual(job.state, "ready");
      assert.equal(job.evidence, null);
      assert.equal(job.attempts, 1);
      assert.equal((await t.db.select().from(mailExtractionBudget)).length, 1);
    } finally {
      await t.dispose();
    }
  }
});
test("new profile respects shared debt and has no background or forwarding inference consumer", async (ctx) => {
  const t = await fixture();
  ctx.after(t.dispose);
  await t.db.insert(mailExtractionBudget).values({
    organizationId: t.box.organizationId,
    tat: Date.now() + EXTRACTION_BUDGET_INTERVAL_MS * EXTRACTION_BUDGET_BURST,
  });
  const response = await t.analyze();
  assert.equal(response.status, 200);
  const pending = requestMailNextSteps.response.parse(await response.json()).facts;
  assert.equal(pending.state, "pending");
  assert.equal(t.calls(), 0);
  const [stored] = await t.db.select().from(mailExtraction);
  assert.ok(stored);
  assert.equal(stored.attempts, 0);
  const source = extractionSource(
    {
      id: t.id,
      organizationId: t.box.organizationId,
      subject: stored.sourceSubject,
      text: stored.sourceBody,
      receivedAt: stored.sourceReceivedAt,
      contentTruncated: false,
      receiptSha256: null,
    },
    "next-steps",
  );
  assert.equal(source.state, "ready");
  await t.db
    .update(mailExtractionBudget)
    .set({ tat: 0 })
    .where(eq(mailExtractionBudget.organizationId, t.box.organizationId));
  await t.db
    .update(mailExtraction)
    .set({ nextAttemptAt: 0 })
    .where(eq(mailExtraction.id, stored.id));
  await processMailExtractions(t.env, {
    organizationId: t.box.organizationId,
    provider: {
      run: async () => {
        throw Error("Background must not infer");
      },
    },
  });
  const [after] = await t.db.select().from(mailExtraction);
  assert.equal(after?.state, "pending");
  assert.equal(after.attempts, 0);
  assert.equal((await t.db.select().from(mailExtractionBudget))[0]?.tat, 0);
});
