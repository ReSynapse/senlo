import { invoiceEvidenceSchema } from "../../src/core/contracts/mail-extraction.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { registerStorageFailureDiagnostics } from "../support/storage-diagnostics.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  mail,
  mailbox,
  mailExtraction,
  mailExtractionBudget,
  forwardDelivery,
  member,
  session,
  accountSecurity,
} from "../../src/worker/db/schema/index.ts";
import {
  currentExtractionSource,
  ensureManualExtraction,
  extractionSource,
  ownedExtraction,
  processMailExtractions,
  EXTRACTION_BUDGET_INTERVAL_MS,
  EXTRACTION_MAX_UNFINISHED,
} from "../../src/worker/mail-extraction-jobs.ts";
import type { MailExtractionProviderPort } from "../../src/worker/mail-extraction-provider.ts";

registerStorageFailureDiagnostics();

function response(text: string) {
  function literal(value: string) {
    const start = text.indexOf(value);
    assert.ok(start >= 0);
    return {
      type: "text",
      value,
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
      invoice_total: { type: "number", value: 1250, confidence: 0.99, p_null: 0.001 },
      invoice_total_literal: literal("1250.00"),
      invoice_currency_literal: literal("EUR"),
      invoice_total_context: literal("Total due: EUR 1250.00"),
    },
    usage: {
      state_tokens: 10,
      image_tokens: 0,
      schema_tokens: 10,
      input_tokens: 20,
      output_tokens: 0,
      passes: 1,
    },
  };
}
async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("extraction-job-owner@example.test");
    await t.request("/api/mailboxes", { cookie: owner.cookie });
    const db = createDb(t.env.DB),
      [candidateBox] = await db.select().from(mailbox);
    assert.ok(candidateBox?.userId);
    const box = candidateBox;
    const userId = candidateBox.userId,
      calls: string[] = [];
    const provider: MailExtractionProviderPort = {
      async run(model, request) {
        assert.equal(model, "@cf/cloudflare/clairic");
        calls.push(request.state);
        return response(request.state);
      },
    };
    async function message(edits: Partial<typeof mail.$inferInsert> = {}) {
      const id = crypto.randomUUID();
      await db.insert(mail).values({
        id,
        organizationId: box.organizationId,
        mailboxId: box.id,
        from: "billing@external.example.test",
        to: box.address,
        subject: "Invoice",
        text: "Total due: EUR 1250.00",
        receivedAt: "2026-10-26T00:00:00.000Z",
        source: "import",
        ...edits,
      });
      return id;
    }
    async function admit(mailId?: string) {
      const admitted = await ensureManualExtraction(
        t.env,
        box.organizationId,
        userId,
        mailId ?? (await message()),
      );
      assert.equal(admitted.state, "ready");
      if (admitted.state !== "ready") throw new Error("Expected admitted synthetic extraction.");
      return admitted.job;
    }
    const [initiatingSession] = await db.select().from(session).where(eq(session.userId, userId));
    const [initiatingSecurity] = await db
      .select()
      .from(accountSecurity)
      .where(eq(accountSecurity.userId, userId));
    assert.ok(initiatingSession && initiatingSecurity);
    const initiatingSessionId = initiatingSession.id,
      initiatingEpoch = initiatingSecurity.epoch;
    // Explicit service-test context: actual D1 session/security revocation is
    // checked. The protected Hono preview tests own real MFA/action-proof coverage.
    async function dispatch() {
      const allowed = await t.env.DB.prepare(`SELECT 1 AS allowed FROM session s
        JOIN account_security a ON a.user_id=s.user_id WHERE s.id=? AND s.user_id=?
        AND s.expires_at>cast(unixepoch('subsecond')*1000 AS integer)
        AND a.epoch=? AND a.operator_blocked=0 AND a.credential_pending IS NULL`)
        .bind(initiatingSessionId, userId, initiatingEpoch)
        .first();
      if (!allowed)
        throw new HTTPException(403, { message: "Synthetic request authority revoked." });
    }
    async function drain(options: Parameters<typeof processMailExtractions>[1] = {}) {
      const [job] = options.jobIds?.[0]
        ? await db.select().from(mailExtraction).where(eq(mailExtraction.id, options.jobIds[0]))
        : (await db.select().from(mailExtraction)).filter(
            (row) => row.state === "pending" || row.state === "processing",
          );
      if (!job) return processMailExtractions(t.env, options);
      return processMailExtractions(
        { ...t.env, securityDispatch: dispatch },
        {
          ...options,
          organizationId: box.organizationId,
          jobIds: [job.id],
          limit: 1,
          manualRequest: { organizationId: box.organizationId, userId, jobId: job.id },
        },
      );
    }
    const read = (id: string) => ownedExtraction(t.env, box.organizationId, id);
    const budget = async () => {
      const [row] = await db
        .select()
        .from(mailExtractionBudget)
        .where(eq(mailExtractionBudget.organizationId, box.organizationId));
      assert.ok(row);
      return row;
    };
    return {
      ...t,
      db,
      box,
      userId,
      provider,
      calls,
      message,
      admit,
      read,
      budget,
      drain,
      dispatch,
    };
  });
}

test("extraction identity uses complete exact UTF-8 input, source and UTC date without silent slicing", () => {
  const message = {
    id: "owned-mail",
    organizationId: "owned-org",
    subject: "Invoice",
    text: "Total due: EUR 1250.00",
    receivedAt: "2026-10-26T00:00:00.000Z",
    contentTruncated: false,
    receiptSha256: null,
  };
  const first = extractionSource(message),
    same = extractionSource({ ...message });
  assert.deepEqual(first, same);
  assert.equal(first.state, "ready");
  if (first.state !== "ready") return;
  assert.equal(first.text, "Subject: Invoice\n\nTotal due: EUR 1250.00");
  assert.equal(first.binding.referenceDate, "2026-10-26");
  for (const edits of [
    { organizationId: "another-org" },
    { text: message.text + "." },
    { receivedAt: "2026-10-27T00:00:00.000Z" },
    { receiptSha256: "a".repeat(64) },
  ]) {
    const changed = extractionSource({ ...message, ...edits });
    assert.equal(changed.state, "ready");
    if (changed.state === "ready") assert.notEqual(changed.id, first.id);
  }
  assert.deepEqual(extractionSource({ ...message, contentTruncated: true }), {
    state: "unknown",
    reason: "incomplete_source",
  });
  assert.deepEqual(extractionSource({ ...message, text: "é".repeat(8192) }), {
    state: "unknown",
    reason: "input_too_large",
  });
  assert.deepEqual(extractionSource({ ...message, receivedAt: "2026-02-30T00:00:00.000Z" }), {
    state: "unknown",
    reason: "invalid_date",
  });
});

test("manual import analysis deduplicates admission and concurrent drains, stores bound facts and never publishes actions", async () => {
  const t = await setup();
  try {
    const mailId = await t.message();
    const jobs = await Promise.all(Array.from({ length: 4 }, () => t.admit(mailId)));
    assert.equal(new Set(jobs.map((job) => job.id)).size, 1);
    assert.equal((await t.db.select().from(mailExtraction)).length, 1);
    await Promise.all(Array.from({ length: 4 }, () => t.drain({ provider: t.provider })));
    const saved = await t.read(jobs[0]!.id);
    assert.equal(saved.state, "ready");
    assert.equal(saved.attempts, 1);
    assert.equal(invoiceEvidenceSchema.parse(saved.evidence).facts.amountMinor, 125000);
    assert.equal(saved.evidence?.binding.sourceSha256, null);
    assert.equal(t.calls.length, 1);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 0);
    await t.drain({ provider: t.provider });
    assert.equal(t.calls.length, 1, "ready facts are never re-inferred to seek another answer");
  } finally {
    await t.dispose();
  }
});

test("missing provider terminates visibly without charging budget or consuming an attempt", async () => {
  const t = await setup();
  try {
    const job = await t.admit();
    await t.drain({ provider: null });
    const saved = await t.read(job.id);
    assert.equal(saved.state, "unknown");
    assert.equal(saved.reason, "provider_unavailable");
    assert.equal(saved.attempts, 0);
    assert.equal((await t.budget()).tat, 0);
  } finally {
    await t.dispose();
  }
});

test("a failed or malformed provider answer consumes one charged attempt and stays unresolved", async () => {
  const t = await setup();
  try {
    for (const failure of ["exception", "malformed"]) {
      const job = await t.admit();
      await t.drain({
        jobIds: [job.id],
        provider: {
          async run() {
            if (failure === "exception") throw new Error("Captured private provider failure.");
            return { answers: { invoice_total: { value: null, guess: 1250 } } };
          },
        },
      });
      const saved = await t.read(job.id);
      assert.equal(saved.state, "unknown");
      assert.equal(saved.attempts, 1);
      assert.equal(saved.evidence, null);
    }
    const charged = (await t.budget()).tat;
    assert.ok(charged > 0);
    await t.drain({ provider: t.provider });
    assert.equal(t.calls.length, 0);
    assert.equal((await t.budget()).tat, charged);
  } finally {
    await t.dispose();
  }
});

test("the real provider deadline is terminal and a late answer never publishes or retries", async () => {
  const t = await setup();
  let release: (() => void) | undefined;
  try {
    const job = await t.admit();
    await t.drain({
      provider: {
        run(_model, request) {
          return new Promise((resolve) => {
            release = () => resolve(response(request.state));
          });
        },
      },
    });
    const saved = await t.read(job.id);
    assert.equal(saved.state, "unknown");
    assert.equal(saved.reason, "provider_timeout");
    assert.equal(saved.attempts, 1);
    assert.equal(saved.evidence, null);
    assert.ok(release);
    release();
    await t.drain({ provider: t.provider });
    assert.equal((await t.read(job.id)).state, "unknown");
    assert.equal(t.calls.length, 0);
  } finally {
    release?.();
    await t.dispose();
  }
});

test("expired or revoked manual interest prevents inference and cost", async () => {
  const t = await setup();
  try {
    const expired = await t.admit();
    await t.db
      .update(mailExtraction)
      .set({ manualUntil: 0 })
      .where(eq(mailExtraction.id, expired.id));
    await t.drain({ provider: t.provider, jobIds: [expired.id] });
    assert.equal((await t.read(expired.id)).state, "unknown");
    const revoked = await t.admit();
    await t.db.update(member).set({ role: "member" }).where(eq(member.userId, t.userId));
    await t.drain({ provider: t.provider, jobIds: [revoked.id] });
    assert.equal((await t.read(revoked.id)).state, "unknown");
    assert.equal(t.calls.length, 0);
    assert.equal((await t.budget()).tat, 0);
  } finally {
    await t.dispose();
  }
});

test("source changes during inference publish no stale facts and cannot be recovered as a ready result", async () => {
  const t = await setup();
  let release = () => {},
    running: ReturnType<typeof processMailExtractions> | undefined;
  try {
    const job = await t.admit();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
      }),
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
    running = t.drain({
      provider: {
        async run(_model, request) {
          entered();
          await held;
          return response(request.state);
        },
      },
    });
    await Promise.race([
      started,
      running.then(() => {
        throw new Error("Provider did not enter the held fixture.");
      }),
    ]);
    await t.db
      .update(mail)
      .set({ text: "The current source changed." })
      .where(eq(mail.id, job.mailId));
    release();
    await running;
    const [stored] = await t.db.select().from(mailExtraction).where(eq(mailExtraction.id, job.id));
    assert.equal(stored?.state, "unknown");
    assert.equal(stored.evidence, null);
    assert.equal((await t.read(job.id)).state, "unknown");
    await t.db.update(mail).set({ text: job.sourceBody }).where(eq(mail.id, job.mailId));
    await t.drain({ provider: t.provider });
    assert.equal(t.calls.length, 0, "a completed denial cannot silently retry later");
  } finally {
    release();
    await running?.catch(() => {});
    await t.dispose();
  }
});

test("aggregate inference debt survives hard-deleted mail/jobs and blocks a fresh binding", async () => {
  const t = await setup();
  try {
    let charged = 0;
    for (let index = 0; index < 3; index++) {
      const job = await t.admit();
      await t.drain({ provider: t.provider, jobIds: [job.id] });
      assert.equal((await t.read(job.id)).state, "ready");
      const tat = (await t.budget()).tat;
      if (charged) assert.equal(tat, charged + EXTRACTION_BUDGET_INTERVAL_MS);
      charged = tat;
      await t.db.delete(mail).where(eq(mail.id, job.mailId));
      assert.equal((await t.db.select().from(mailExtraction)).length, 0);
      assert.equal((await t.budget()).tat, charged);
    }
    const fresh = await t.admit();
    await t.drain({ provider: t.provider, jobIds: [fresh.id] });
    const saved = await t.read(fresh.id);
    assert.equal(saved.state, "pending");
    assert.equal(saved.reason, "budget_wait");
    assert.equal(saved.attempts, 0);
    assert.equal(t.calls.length, 3);
    assert.equal((await t.budget()).tat, charged);
  } finally {
    await t.dispose();
  }
});

test("unknown committed claim receipts never dispatch; crash leases recover only within three charged attempts", async () => {
  const t = await setup(),
    original = t.env.DB;
  try {
    const job = await t.admit();
    t.env.DB = new Proxy(original, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            await target.batch(statements);
            throw new Error("Captured lost admission receipt.");
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let previous = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      await t.drain({ provider: t.provider });
      const saved = await t.read(job.id);
      assert.equal(saved.state, "processing");
      assert.equal(saved.attempts, attempt);
      const tat = (await t.budget()).tat;
      if (previous) assert.equal(tat, previous + EXTRACTION_BUDGET_INTERVAL_MS);
      previous = tat;
      await t.db.update(mailExtraction).set({ leaseUntil: 0 }).where(eq(mailExtraction.id, job.id));
    }
    t.env.DB = original;
    await t.drain({ provider: t.provider });
    assert.equal((await t.read(job.id)).reason, "attempts_exhausted");
    assert.equal((await t.budget()).tat, previous);
    assert.equal(t.calls.length, 0);
  } finally {
    t.env.DB = original;
    await t.dispose();
  }
});

test("a manual request targets one job and admission never grows beyond unfinished cap", async () => {
  const t = await setup();
  try {
    const jobs = [];
    for (let index = 0; index < EXTRACTION_MAX_UNFINISHED; index++) jobs.push(await t.admit());
    const refused = await ensureManualExtraction(
      t.env,
      t.box.organizationId,
      t.userId,
      await t.message(),
    );
    assert.deepEqual(refused, { state: "unknown", reason: "extraction_admission_unavailable" });
    assert.equal((await t.db.select().from(mailExtraction)).length, EXTRACTION_MAX_UNFINISHED);
    const result = await t.drain({ provider: t.provider, limit: 99 });
    assert.equal(result.processed, 1);
    assert.equal(t.calls.length, 1);
    assert.equal(
      (await t.db.select().from(mailExtraction)).filter((job) => job.state === "pending").length,
      EXTRACTION_MAX_UNFINISHED - 1,
    );
    const same = await t.admit(jobs[1]!.mailId);
    assert.equal(same.id, jobs[1]!.id, "exact existing jobs remain recoverable at the cap");
  } finally {
    await t.dispose();
  }
});

test("drafts, foreign identities and recovery mode admit no inference or forwarding", async () => {
  const t = await setup();
  try {
    const draft = await t.message({ folder: "drafts", originFolder: "drafts" });
    assert.deepEqual(await ensureManualExtraction(t.env, t.box.organizationId, t.userId, draft), {
      state: "unknown",
      reason: "invalid_source",
    });
    const job = await t.admit();
    await assert.rejects(
      ownedExtraction(t.env, "foreign-org", job.id),
      (error) => error instanceof HTTPException && error.status === 404,
    );
    await assert.rejects(
      currentExtractionSource(t.env, "foreign-org", job.mailId),
      (error) => error instanceof HTTPException && error.status === 404,
    );
    await assert.rejects(
      ensureManualExtraction(t.env, t.box.organizationId, "foreign-user", job.mailId),
      (error) => error instanceof HTTPException && error.status === 403,
    );
    t.env.SERVICE_MODE = "recovery";
    await assert.rejects(
      t.drain({ provider: t.provider }),
      (error) => error instanceof HTTPException && error.status === 503,
    );
    t.env.SERVICE_MODE = "live";
    assert.equal(t.calls.length, 0);
    assert.equal((await t.budget()).tat, 0);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 0);
  } finally {
    await t.dispose();
  }
});

for (const state of ["pending", "processing"] as const) {
  for (const revocation of ["session"] as const) {
    test(`raw cron leaves manual-only ${state} work unchanged after ${revocation} revocation`, async () => {
      const t = await setup(),
        original = t.env.DB;
      try {
        // Establish real prior debt and immutable ready evidence first.
        const ready = await t.admit();
        await t.drain({ provider: t.provider, jobIds: [ready.id] });
        assert.equal(t.calls.length, 1);
        const job = await t.admit();
        if (state === "processing") {
          // Actual atomic admission commits, but its receipts are lost. No AI
          // dispatch occurs; cron later sees the resulting expired claim.
          t.env.DB = new Proxy(original, {
            get(target, key) {
              if (key === "batch")
                return async (statements: D1PreparedStatement[]) => {
                  await target.batch(statements);
                  throw new Error("Captured lost manual admission receipt.");
                };
              const value: unknown = Reflect.get(target, key);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });
          await t.drain({ provider: t.provider, jobIds: [job.id] });
          t.env.DB = original;
          await t.db
            .update(mailExtraction)
            .set({ leaseUntil: 0 })
            .where(eq(mailExtraction.id, job.id));
        }
        const before = await t.read(job.id),
          readyBefore = await t.read(ready.id),
          debtBefore = await t.budget();
        assert.equal(before.state, state);
        assert.equal(before.attempts, state === "processing" ? 1 : 0);
        assert.ok(before.manualUntil > Date.now());
        await t.db.delete(session).where(eq(session.userId, t.userId));
        assert.equal(
          (await t.db.select().from(member).where(eq(member.userId, t.userId)))[0]?.role,
          "owner",
        );
        await processMailExtractions(t.env, { provider: t.provider });
        assert.equal(
          t.calls.length,
          1,
          "cron cannot copy manual source to AI after personal revocation",
        );
        assert.deepEqual(
          await t.read(job.id),
          before,
          "cron cannot publish or terminalize manual-only work",
        );
        assert.deepEqual(await t.read(ready.id), readyBefore, "ready facts remain reusable");
        assert.deepEqual(await t.budget(), debtBefore, "conservative debt remains unchanged");
        assert.deepEqual(await t.db.select().from(forwardDelivery), []);
      } finally {
        t.env.DB = original;
        await t.dispose();
      }
    });
  }
}

test("manual inference refuses unhooked or mismatched request contexts before admission", async () => {
  const t = await setup();
  try {
    const job = await t.admit(),
      before = await t.read(job.id),
      budget = await t.budget();
    const exact = {
      jobIds: [job.id],
      organizationId: t.box.organizationId,
      limit: 1,
      provider: t.provider,
      manualRequest: { jobId: job.id, organizationId: t.box.organizationId, userId: t.userId },
    };
    for (const options of [
      exact,
      { ...exact, jobIds: ["another-job"] },
      { ...exact, limit: 5 },
      { ...exact, organizationId: "foreign-org" },
    ]) {
      await assert.rejects(
        processMailExtractions(
          options === exact ? t.env : { ...t.env, securityDispatch: t.dispatch },
          options,
        ),
        (error) => error instanceof HTTPException && error.status === 403,
      );
    }
    assert.deepEqual(await t.read(job.id), before);
    assert.deepEqual(await t.budget(), budget);
    assert.equal(t.calls.length, 0);
  } finally {
    await t.dispose();
  }
});

test("an authorized request can recover an expired manual claim without resetting debt", async () => {
  const t = await setup(),
    original = t.env.DB;
  try {
    const job = await t.admit();
    t.env.DB = new Proxy(original, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            await target.batch(statements);
            throw new Error("Captured lost authorized claim receipt.");
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await t.drain({ provider: t.provider, jobIds: [job.id] });
    t.env.DB = original;
    const charged = (await t.budget()).tat;
    assert.equal((await t.read(job.id)).state, "processing");
    await t.db.update(mailExtraction).set({ leaseUntil: 0 }).where(eq(mailExtraction.id, job.id));
    await processMailExtractions(t.env, { provider: t.provider });
    assert.equal(t.calls.length, 0);
    await t.drain({ provider: t.provider, jobIds: [job.id] });
    const saved = await t.read(job.id);
    assert.equal(saved.state, "ready");
    assert.equal(saved.attempts, 2);
    assert.equal(invoiceEvidenceSchema.parse(saved.evidence).facts.amountMinor, 125000);
    assert.equal((await t.budget()).tat, charged + EXTRACTION_BUDGET_INTERVAL_MS);
    assert.equal(t.calls.length, 1);
  } finally {
    t.env.DB = original;
    await t.dispose();
  }
});

test("cron expires manual-only interest without inference or debt so unfinished admission capacity can recover", async () => {
  const t = await setup();
  try {
    for (let index = 0; index < EXTRACTION_MAX_UNFINISHED; index++) await t.admit();
    const extraMail = await t.message(),
      before = await t.db.select().from(mailExtraction),
      budget = await t.budget();
    assert.deepEqual(
      await ensureManualExtraction(t.env, t.box.organizationId, t.userId, extraMail),
      {
        state: "unknown",
        reason: "extraction_admission_unavailable",
      },
    );
    await processMailExtractions(t.env, { provider: t.provider });
    assert.deepEqual(
      await t.db.select().from(mailExtraction),
      before,
      "current manual interest is not background authority or cleanup permission",
    );
    assert.equal(t.calls.length, 0);
    assert.deepEqual(await t.budget(), budget);
    await t.db.update(mailExtraction).set({ manualUntil: 1 });
    const expired = await processMailExtractions(t.env, { provider: t.provider });
    assert.equal(expired.processed, 1);
    assert.equal(expired.unknown, 1);
    assert.equal(t.calls.length, 0);
    assert.deepEqual(await t.budget(), budget);
    const rows = await t.db.select().from(mailExtraction);
    const terminal = rows.filter((row) => row.state === "unknown");
    assert.equal(terminal.length, 1);
    assert.equal(terminal[0]!.evidence, null);
    assert.equal(terminal[0]!.attempts, 0);
    const admitted = await ensureManualExtraction(t.env, t.box.organizationId, t.userId, extraMail);
    assert.equal(admitted.state, "ready", "denial-only expiry releases one unfinished slot");
    assert.equal(
      (await t.db.select().from(mailExtraction)).filter((row) => row.state === "pending").length,
      EXTRACTION_MAX_UNFINISHED,
    );
    assert.deepEqual(await t.db.select().from(forwardDelivery), []);
  } finally {
    await t.dispose();
  }
});

test("denial cleanup preserves manual interest renewed after its scan and immediately before the terminal write", async () => {
  const t = await setup(),
    original = t.env.DB;
  try {
    const job = await t.admit();
    await t.db.update(mailExtraction).set({ manualUntil: 1 }).where(eq(mailExtraction.id, job.id));
    const budget = await t.budget();
    let renewed: Awaited<ReturnType<typeof t.read>> | undefined;
    function intercept(statement: D1PreparedStatement): D1PreparedStatement {
      return new Proxy(statement, {
        get(target, key) {
          if (key === "bind") return (...values: unknown[]) => intercept(target.bind(...values));
          if (key === "run")
            return async () => {
              assert.equal(renewed, undefined, "only one bounded denial write should be attempted");
              // The scan has observed expired interest. An independently authorized
              // request now refreshes the exact existing job without changing its revision.
              const admitted = await ensureManualExtraction(
                { ...t.env, DB: original },
                t.box.organizationId,
                t.userId,
                job.mailId,
              );
              assert.equal(admitted.state, "ready");
              if (admitted.state !== "ready") throw new Error("Expected renewed owned interest.");
              renewed = admitted.job;
              assert.ok(renewed.manualUntil > Date.now());
              assert.equal(renewed.revision, job.revision);
              return target.run();
            };
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }
    t.env.DB = new Proxy(original, {
      get(target, key) {
        if (key === "prepare")
          return (query: string) => {
            const statement = target.prepare(query);
            return /UPDATE mail_extraction SET state='unknown',reason=/.test(query)
              ? intercept(statement)
              : statement;
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await processMailExtractions(t.env, { provider: t.provider });
    t.env.DB = original;
    assert.ok(renewed, "the fixture must renew at the denial-write boundary");
    assert.deepEqual(
      await t.read(job.id),
      renewed,
      "the stale denial cannot cancel newly live manual interest",
    );
    assert.equal(renewed.state, "pending");
    assert.equal(renewed.attempts, 0);
    assert.equal(renewed.evidence, null);
    assert.equal(t.calls.length, 0);
    assert.deepEqual(await t.budget(), budget);
    assert.deepEqual(await t.db.select().from(forwardDelivery), []);
  } finally {
    t.env.DB = original;
    await t.dispose();
  }
});
