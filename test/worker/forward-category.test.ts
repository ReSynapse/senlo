import assert from "node:assert/strict";
import { registerStorageFailureDiagnostics } from "../support/storage-diagnostics.ts";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  category,
  forwardDelivery,
  forwardDestination,
  forwardRule,
  mail,
  mailbox,
} from "../../src/worker/db/schema/index.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import { processInboundArrival } from "../../src/worker/mail-jobs.ts";
import { createLogger } from "../../src/worker/observability/log.ts";
import { forwardConditionsSchema } from "../../src/core/contracts/mail-forwarding.ts";
import {
  evaluateCategoryForwarding,
  recoverCategoryForwarding,
} from "../../src/worker/forward-category.ts";
import { CATEGORY_FORWARD_GRACE_MS } from "../../src/worker/forward-enqueue.ts";
import { currentForwardDeliveryAuthority } from "../../src/worker/mail-forwarding.ts";
import { setSpamVerdict } from "../../src/worker/mail-spam.ts";
import type { AppBindings } from "../../src/worker/env.ts";

registerStorageFailureDiagnostics();

const encoder = new TextEncoder();
type Answer = { choice: string; probability: number } | Error;

async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("category-forward-owner@example.test");
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { id: string }[] };
    const db = createDb(t.env.DB),
      [box] = await db.select().from(mailbox).where(eq(mailbox.id, mailboxes[0]!.id));
    assert.ok(box);
    const categories = await db
      .select()
      .from(category)
      .where(eq(category.organizationId, box.organizationId));
    const invoices = categories.find((row) => row.name === "Invoices"),
      work = categories.find((row) => row.name === "Work");
    assert.ok(invoices && work, "new workspaces start with editable default categories");
    const destinationId = crypto.randomUUID(),
      ruleId = crypto.randomUUID(),
      now = Date.now();
    await db.insert(forwardDestination).values({
      id: destinationId,
      organizationId: box.organizationId,
      address: "accounting@external.example.test",
      state: "verified",
      revision: 1,
      expiresAt: now,
      sentAt: now,
      verifiedAt: now,
      createdAt: now,
    });
    await db.insert(forwardRule).values({
      id: ruleId,
      organizationId: box.organizationId,
      mailboxId: box.id,
      destinationId,
      name: "Invoices to accounting",
      enabled: true,
      conditions: forwardConditionsSchema.parse({}),
      categoryId: invoices.id,
      createdAt: now,
    });
    let answer: Answer = { choice: invoices.id, probability: 0.95 },
      duringInference: () => Promise<void> = async () => {};
    const ai: NonNullable<AppBindings["AI"]> = {
      async run() {
        await duringInference();
        if (answer instanceof Error) throw answer;
        return {
          answers: {
            category: {
              choice: answer.choice,
              probabilities: { [answer.choice]: answer.probability },
            },
          },
        };
      },
    } as NonNullable<AppBindings["AI"]>;
    t.env.AI = ai;
    async function deliver(subject: string) {
      const bytes = encoder.encode(
        [
          "From: Billing <billing@remote.example.test>",
          `To: ${box!.address}`,
          `Subject: ${subject}`,
          `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Invoice INV-7 total due EUR 1,250.00.",
          "",
        ].join("\r\n"),
      );
      const pending: Promise<unknown>[] = [];
      const receipt = await receiveInbound(
        {
          from: "billing@remote.example.test",
          to: box!.address,
          rawSize: bytes.length,
          raw: new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          headers: new Headers(),
          setReject(reason) {
            throw new Error(`Unexpected rejection: ${reason}`);
          },
          forward: async () => ({ messageId: "not-used" }),
          reply: async () => ({ messageId: "not-used" }),
        },
        t.env,
        { waitUntil: (promise) => void pending.push(promise) },
        { dispatchForwarding: false },
      );
      await Promise.all(pending);
      assert.ok(receipt);
      return receipt.mailId;
    }
    const deliveries = (mailId: string) =>
      db
        .select()
        .from(forwardDelivery)
        .where(
          and(
            eq(forwardDelivery.organizationId, box!.organizationId),
            eq(forwardDelivery.mailId, mailId),
          ),
        );
    return {
      t,
      db,
      box,
      owner,
      invoices,
      work,
      ruleId,
      destinationId,
      deliver,
      deliveries,
      setAnswer(next: Answer) {
        answer = next;
      },
      setDuringInference(action: () => Promise<void>) {
        duringInference = action;
      },
    };
  });
}

test("a confident Invoices classification releases one copy; other categories create none", async () => {
  const f = await setup();
  try {
    const invoice = await f.deliver("Invoice INV-7");
    const [released] = await f.deliveries(invoice);
    assert.equal(released?.state, "held");
    assert.equal(released?.reason, "sender_unverified");
    assert.deepEqual(released?.matchingRules, [{ id: f.ruleId, revision: 0 }]);
    assert.equal(
      await currentForwardDeliveryAuthority(
        f.db,
        f.box.organizationId,
        released!,
        f.t.env.MAIL_DOMAIN,
      ),
      true,
    );
    // Moving the message out of Invoices later revokes authority for the queued copy.
    await f.db
      .update(mail)
      .set({ categoryId: f.work.id, classificationModel: null, confidence: null })
      .where(eq(mail.id, invoice));
    assert.equal(
      await currentForwardDeliveryAuthority(
        f.db,
        f.box.organizationId,
        released!,
        f.t.env.MAIL_DOMAIN,
      ),
      false,
    );

    f.setAnswer({ choice: f.work.id, probability: 0.97 });
    assert.deepEqual(await f.deliveries(await f.deliver("Project kickoff")), []);
  } finally {
    await f.t.dispose();
  }
});

test("uncertain, manual or unavailable classification never forwards", async () => {
  const f = await setup();
  try {
    f.setAnswer({ choice: f.invoices.id, probability: 0.7 });
    const [low] = await f.deliveries(await f.deliver("Maybe an invoice"));
    assert.equal(low?.state, "cancelled");
    assert.equal(low?.reason, "low_confidence");

    f.setAnswer({ choice: f.invoices.id, probability: 0.95 });
    f.setDuringInference(async () => {
      await f.db
        .update(mail)
        .set({ categoryId: f.invoices.id })
        .where(eq(mail.subject, "Hand sorted"));
    });
    const [manual] = await f.deliveries(await f.deliver("Hand sorted"));
    assert.equal(manual?.state, "cancelled");
    assert.equal(manual?.reason, "classification_changed");
    f.setDuringInference(async () => {});

    f.setDuringInference(async () => {
      await f.db.update(forwardRule).set({ revision: 1 }).where(eq(forwardRule.id, f.ruleId));
    });
    const [edited] = await f.deliveries(await f.deliver("Rule edited meanwhile"));
    assert.equal(edited?.state, "cancelled");
    assert.equal(edited?.reason, "rule_changed");
    f.setDuringInference(async () => {});
    await f.db.update(forwardRule).set({ revision: 0 }).where(eq(forwardRule.id, f.ruleId));

    f.t.env.AI = undefined;
    const [unavailable] = await f.deliveries(await f.deliver("No classifier"));
    assert.equal(unavailable?.state, "cancelled");
    assert.equal(unavailable?.reason, "classification_unavailable");
  } finally {
    await f.t.dispose();
  }
});

test("failed classification retries within a budget and then stays unforwarded", async () => {
  const f = await setup();
  try {
    f.setAnswer(new Error("provider unavailable"));
    const failing = await f.deliver("Invoice during outage");
    let [row] = await f.deliveries(failing);
    assert.equal(row?.state, "classifying");
    assert.equal(row?.classificationAttempts, 1);
    assert.equal(row?.attempts, 0);
    let later = Date.now() + CATEGORY_FORWARD_GRACE_MS + 1;
    await recoverCategoryForwarding(f.t.env, { now: later, dispatch: false });
    [row] = await f.deliveries(failing);
    assert.equal(row?.state, "classifying");
    assert.equal(row?.classificationAttempts, 2);
    assert.equal(row?.attempts, 0);
    later += CATEGORY_FORWARD_GRACE_MS + 1;
    await recoverCategoryForwarding(f.t.env, { now: later, dispatch: false });
    [row] = await f.deliveries(failing);
    assert.equal(row?.state, "cancelled");
    assert.equal(row?.reason, "classification_unavailable");

    const recovered = await f.deliver("Invoice after outage");
    f.setAnswer({ choice: f.invoices.id, probability: 0.9 });
    later = Date.now() + CATEGORY_FORWARD_GRACE_MS + 1;
    const result = await recoverCategoryForwarding(f.t.env, { now: later, dispatch: false });
    const [released] = await f.deliveries(recovered);
    assert.equal(released?.state, "held");
    assert.deepEqual(result.released, [released!.id]);
    // Evaluation is idempotent once the copy has left the classifying state.
    assert.deepEqual(
      (await evaluateCategoryForwarding(f.t.env, f.box.organizationId, recovered)).released,
      [],
    );
  } finally {
    await f.t.dispose();
  }
});

test("an unconditional rule forwards immediately without carrying the category rule", async () => {
  const f = await setup();
  try {
    const plainRule = crypto.randomUUID();
    await f.db.insert(forwardRule).values({
      id: plainRule,
      organizationId: f.box.organizationId,
      mailboxId: f.box.id,
      destinationId: f.destinationId,
      name: "Everything from billing",
      enabled: true,
      conditions: forwardConditionsSchema.parse({ fromContains: "billing@" }),
      createdAt: Date.now(),
    });
    f.setAnswer({ choice: f.work.id, probability: 0.99 });
    const [row] = await f.deliveries(await f.deliver("Statement"));
    assert.equal(row?.state, "held");
    assert.deepEqual(row?.matchingRules, [{ id: plainRule, revision: 0 }]);
  } finally {
    await f.t.dispose();
  }
});

test("marking a waiting message as spam cancels its classifying copy", async () => {
  const f = await setup();
  try {
    f.setAnswer(new Error("slow provider"));
    const id = await f.deliver("Suspicious invoice");
    const [message] = await f.db.select().from(mail).where(eq(mail.id, id));
    const [user] = await f.t.env.DB.prepare("SELECT id FROM user LIMIT 1")
      .all<{ id: string }>()
      .then((result) => result.results);
    await setSpamVerdict(f.t.env, f.box.organizationId, user!.id, id, {
      verdict: "spam",
      revision: message!.spamRevision,
    });
    const [row] = await f.deliveries(id);
    assert.equal(row?.state, "cancelled");
    assert.equal(row?.spamBlocked, true);
    f.setAnswer({ choice: f.invoices.id, probability: 0.99 });
    const later = Date.now() + CATEGORY_FORWARD_GRACE_MS + 1;
    assert.deepEqual(
      (await recoverCategoryForwarding(f.t.env, { now: later, dispatch: false })).released,
      [],
    );
  } finally {
    await f.t.dispose();
  }
});

test("rules accept only owned categories and keep used categories from deletion", async () => {
  const f = await setup();
  try {
    const call = (path: string, method: string, body?: unknown) =>
      f.t.request(path, {
        cookie: f.owner.cookie,
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const rule = {
      mailboxId: f.box.id,
      destinationId: f.destinationId,
      name: "Work copies",
      enabled: true,
      conditions: {},
    };
    const foreign = await call("/api/mail-forwarding/rules", "POST", {
      ...rule,
      id: crypto.randomUUID(),
      categoryId: "not-this-workspace",
    });
    assert.equal(foreign.status, 404);
    const id = crypto.randomUUID();
    const created = await call("/api/mail-forwarding/rules", "POST", {
      ...rule,
      id,
      categoryId: f.work.id,
    });
    assert.equal(created.status, 200);
    assert.equal(
      ((await created.json()) as { rule: { categoryId: string } }).rule.categoryId,
      f.work.id,
    );
    // Older clients that omit the field keep creating unconditional rules.
    const legacy = await call("/api/mail-forwarding/rules", "POST", {
      ...rule,
      id: crypto.randomUUID(),
    });
    assert.equal(((await legacy.json()) as { rule: { categoryId: null } }).rule.categoryId, null);

    // An older client's edit omits the category and must keep it rather than widen the rule.
    const renamed = await call(`/api/mail-forwarding/rules/${id}`, "PUT", {
      ...rule,
      name: "Work copies (renamed)",
      revision: 0,
    });
    assert.equal(renamed.status, 200);
    assert.equal(
      ((await renamed.json()) as { rule: { categoryId: string } }).rule.categoryId,
      f.work.id,
    );
    const blocked = await call(`/api/categories/${f.work.id}`, "DELETE");
    assert.equal(blocked.status, 409);
    assert.equal((await f.db.select().from(category).where(eq(category.id, f.work.id))).length, 1);
    const [saved] = await f.db.select().from(forwardRule).where(eq(forwardRule.id, id));
    assert.equal(saved?.categoryId, f.work.id);

    assert.equal(
      (await call(`/api/mail-forwarding/rules/${id}/remove`, "POST", { revision: 1 })).status,
      200,
    );
    assert.equal((await call(`/api/categories/${f.work.id}`, "DELETE")).status, 200);
  } finally {
    await f.t.dispose();
  }
});

test("a workspace with AI off sends no mail to AI and holds category copies; turning it on applies to new mail", async () => {
  const f = await setup();
  try {
    let calls = 0;
    f.setDuringInference(async () => {
      calls++;
    });
    const choose = (mailAi: boolean) =>
      f.t.request("/api/workspace-ai", {
        method: "PUT",
        cookie: f.owner.cookie,
        body: JSON.stringify({ organizationId: f.box.organizationId, mailAi }),
      });
    assert.equal((await choose(false)).status, 200);
    const id = await f.deliver("Invoice while AI is off");
    const [received] = await f.db.select().from(mail).where(eq(mail.id, id));
    assert.equal(received?.categoryId, null);
    assert.equal(received?.classificationModel, null);
    const [copy] = await f.deliveries(id);
    assert.equal(copy?.state, "cancelled");
    assert.equal(copy?.reason, "classification_unavailable");
    await recoverCategoryForwarding(f.t.env, { now: Date.now() + CATEGORY_FORWARD_GRACE_MS });
    // A queued arrival replayed later still sends nothing to the model.
    await processInboundArrival(
      f.t.env,
      {
        kind: "inbound",
        organizationId: f.box.organizationId,
        mailId: id,
        extractionIds: [],
        awaitingCategory: true,
      },
      createLogger({ env: "test" }),
      { dispatchForwarding: false },
    );
    const manual = await f.t.request(`/api/mail/${id}/classify`, {
      method: "POST",
      cookie: f.owner.cookie,
      body: JSON.stringify({ model: "clef-flash" }),
    });
    assert.equal(manual.status, 409);
    assert.equal(calls, 0);
    // People can still file mail themselves.
    const patched = await f.t.request(`/api/mail/${id}`, {
      method: "PATCH",
      cookie: f.owner.cookie,
      body: JSON.stringify({ categoryId: f.work.id }),
    });
    assert.equal(patched.status, 200);
    assert.equal((await choose(true)).status, 200);
    const [unchanged] = await f.db.select().from(mail).where(eq(mail.id, id));
    assert.equal(unchanged?.categoryId, f.work.id);
    assert.equal(calls, 0);
    const later = await f.deliver("Invoice after AI is back on");
    const [categorised] = await f.db.select().from(mail).where(eq(mail.id, later));
    assert.equal(categorised?.categoryId, f.invoices.id);
    assert.equal(calls, 1);
  } finally {
    await f.t.dispose();
  }
});
