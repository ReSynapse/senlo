import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  forwardDelivery,
  forwardDestination,
  mail,
  mailbox,
  mailExtraction,
  member,
} from "../../src/worker/db/schema/index.ts";
import { capturedDetails, detailsBody } from "../support/mail-details.ts";
import { requestMailDetails, getMailDetails } from "../../src/core/contracts/mail-details.ts";
import { createForwardRule, updateForwardRule } from "../../src/worker/mail-forwarding.ts";
import {
  MAX_FORWARD_RULES,
  forwardRuleInput,
  forwardRuleEditInput,
} from "../../src/core/contracts/mail-forwarding.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import { prepareForwardDeliveryAuthority } from "../../src/worker/forward-authority.ts";
import { evaluateCategoryForwarding } from "../../src/worker/forward-category.ts";
import { sensitiveSecurityRequest } from "../../src/worker/account-security-guard.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import {
  enrollFixtureAccountProtection,
  requestWithFixtureActionProof,
} from "../support/account-protection.ts";
async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("details-owner@example.test");
    await t.request("/api/mailboxes", { cookie: owner.cookie });
    const cookie = await t.verifyEmail("details-owner@example.test", owner.cookie),
      db = createDb(t.env.DB);
    const [candidate] = await db.select().from(mailbox);
    assert.ok(candidate);
    const box = candidate;
    let calls = 0,
      mode: "ready" | "missing" | "low" = "ready";
    t.env.AI = {
      async run(model: string, input: { state: unknown }) {
        if (model !== "@cf/cloudflare/clairic") return { answers: {} };
        calls++;
        assert.equal(typeof input.state, "string");
        return capturedDetails(input.state as string, mode);
      },
    } as NonNullable<AppBindings["AI"]>;
    const id = crypto.randomUUID();
    await db.insert(mail).values({
      id,
      organizationId: box.organizationId,
      mailboxId: box.id,
      from: "sender@remote.example.test",
      to: box.address,
      subject: "Contract",
      text: detailsBody,
      source: "import",
      receivedAt: "2026-10-28T10:00:00.000Z",
    });
    const read = (mailId: string = id, extractionId?: string) =>
      t.request(
        `/api/mail/${mailId}/details${extractionId ? `?extractionId=${extractionId}` : ""}`,
        { cookie },
      );
    const analyze = (mailId: string = id) =>
      t.request(`/api/mail/${mailId}/details`, { cookie, method: "POST", body: "{}" });
    const destinationId = crypto.randomUUID(),
      now = Date.now();
    await db.insert(forwardDestination).values({
      id: destinationId,
      organizationId: box.organizationId,
      address: "details-target@remote.example.test",
      state: "verified",
      expiresAt: now,
      sentAt: now,
      verifiedAt: now,
      createdAt: now,
    });
    const addRule = () =>
      createForwardRule(
        t.env,
        box.organizationId,
        forwardRuleInput.parse({
          id: crypto.randomUUID(),
          mailboxId: box.id,
          destinationId,
          name: "Project deadline",
          enabled: true,
          conditions: {
            details: {
              project: { comparison: "eq", value: "RES-42" },
              dueDate: { comparison: "before", value: "2026-11-04" },
            },
          },
        }),
      );
    async function deliver() {
      const raw = new TextEncoder().encode(
        [
          "From: sender@remote.example.test",
          `To: ${box.address}`,
          "Subject: Project contract",
          `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          detailsBody,
        ].join("\r\n"),
      );
      const background: Promise<unknown>[] = [];
      const result = await receiveInbound(
        {
          from: "sender@remote.example.test",
          to: box.address,
          rawSize: raw.length,
          raw: new ReadableStream({
            start(controller) {
              controller.enqueue(raw);
              controller.close();
            },
          }),
          headers: new Headers(),
          forward: async () => ({ messageId: "unused" }),
          reply: async () => ({ messageId: "unused" }),
          setReject(reason) {
            throw new Error(reason);
          },
        },
        t.env,
        {
          waitUntil(work) {
            background.push(work);
          },
        } as ExecutionContext,
        { dispatchForwarding: false },
      );
      await Promise.all(background);
      assert.ok(result);
      return result;
    }
    return {
      ...t,
      db,
      cookie,
      box,
      id,
      read,
      analyze,
      addRule,
      deliver,
      calls: () => calls,
      mode(value: typeof mode) {
        mode = value;
      },
    };
  });
}
test("neutral detail analysis is source-bound, reuses one job and never creates historical actions; foreign and revoked reads fail", async () => {
  const t = await setup();
  try {
    assert.equal(sensitiveSecurityRequest("POST", `/api/mail/${t.id}/details`), true);
    assert.equal(
      getMailDetails.response.parse(await (await t.read()).json()).facts.reason,
      "missing_evidence",
    );
    assert.equal(t.calls(), 0);
    const response = await t.analyze();
    assert.equal(response.status, 200, await response.clone().text());
    const receipt = requestMailDetails.response.parse(await response.json()).facts;
    assert.equal(receipt.state, "ready");
    assert.equal(receipt.evidence?.facts.dueDate?.value, "2026-11-02");
    assert.deepEqual(
      getMailDetails.response.parse(await (await t.read(t.id, receipt.extractionId!)).json()).facts,
      receipt,
    );
    assert.equal((await t.analyze()).status, 200);
    assert.equal(t.calls(), 1);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 0);
    assert.equal((await t.read("foreign")).status, 404);
    await t.db.update(mail).set({ text: "Changed source" }).where(eq(mail.id, t.id));
    assert.equal(
      getMailDetails.response.parse(await (await t.read(t.id, receipt.extractionId!)).json()).facts
        .reason,
      "source_changed",
    );
    await t.db
      .update(member)
      .set({ role: "member" })
      .where(eq(member.organizationId, t.box.organizationId));
    assert.equal((await t.read()).status, 403);
  } finally {
    await t.dispose();
  }
});
test("live project/date conditions hold a copy once and pin exact evidence through final release; old clients cannot erase conditions", async () => {
  const t = await setup();
  try {
    const rule = await t.addRule();
    const legacy = await updateForwardRule(
      t.db,
      t.box.organizationId,
      rule.id,
      forwardRuleEditInput.parse({
        mailboxId: rule.mailboxId,
        destinationId: rule.destinationId,
        name: rule.name,
        enabled: true,
        conditions: {},
        revision: rule.revision,
      }),
    );
    assert.deepEqual(legacy.conditions.details, rule.conditions.details);
    const arrival = await t.deliver();
    try {
      await evaluateCategoryForwarding(t.env, t.box.organizationId, arrival.mailId);
    } catch (caught) {
      throw (caught as Error & { cause?: Error }).cause ?? caught;
    }
    const [copy] = await t.db
      .select()
      .from(forwardDelivery)
      .where(eq(forwardDelivery.mailId, arrival.mailId));
    assert.ok(copy);
    assert.equal(copy.state, "held");
    assert.equal(t.calls(), 1);
    assert.ok(copy.matchingRules[0]?.detailsExtractionId);
    assert.equal(copy.attempts, 0);
    const proof = await prepareForwardDeliveryAuthority(t.env, copy);
    const accepted = await t.db
      .update(forwardDelivery)
      .set({ reason: "verified_test" })
      .where(and(eq(forwardDelivery.id, copy.id), proof))
      .returning();
    assert.equal(accepted.length, 1);
    const [job] = await t.db
      .select()
      .from(mailExtraction)
      .where(eq(mailExtraction.id, copy.matchingRules[0]!.detailsExtractionId!));
    assert.ok(job?.evidence);
    const altered = JSON.parse(JSON.stringify(job.evidence));
    altered.facts.title.value = "different";
    await t.db
      .update(mailExtraction)
      .set({ evidence: altered })
      .where(eq(mailExtraction.id, job.id));
    const refused = await t.db
      .update(forwardDelivery)
      .set({ state: "pending" })
      .where(and(eq(forwardDelivery.id, copy.id), proof))
      .returning();
    assert.equal(refused.length, 0);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 1);
  } finally {
    await t.dispose();
  }
});
test("missing and low-confidence detail conditions never release a live copy", async () => {
  for (const mode of ["missing", "low"] as const) {
    const t = await setup();
    try {
      t.mode(mode);
      await t.addRule();
      const arrival = await t.deliver();
      const [copy] = await t.db
        .select()
        .from(forwardDelivery)
        .where(eq(forwardDelivery.mailId, arrival.mailId));
      assert.ok(copy);
      assert.equal(copy.state, "cancelled");
      assert.equal(copy.attempts, 0);
    } finally {
      await t.dispose();
    }
  }
});

test("protected detail analysis requires an exact action proof; read recovery remains pure", async () => {
  const t = await setup();
  try {
    const cookie = await enrollFixtureAccountProtection(t, t.cookie, "correct-horse-battery");
    const path = `/api/mail/${t.id}/details`;
    assert.equal((await t.request(path, { cookie, method: "POST", body: "{}" })).status, 403);
    assert.equal(t.calls(), 0);
    const response = await requestWithFixtureActionProof(t, path, {
      cookie,
      method: "POST",
      body: "{}",
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(requestMailDetails.response.parse(await response.json()).facts.state, "ready");
    assert.equal(t.calls(), 1);
    assert.equal((await t.request(path, { cookie })).status, 200);
    assert.equal(t.calls(), 1);
  } finally {
    await t.dispose();
  }
});

test("all supported matching rules share one source proof without exceeding D1 binds or repeating job reads", async () => {
  const t = await setup();
  try {
    for (let index = 0; index < MAX_FORWARD_RULES; index++) await t.addRule();
    const arrival = await t.deliver();
    const [copy] = await t.db
      .select()
      .from(forwardDelivery)
      .where(eq(forwardDelivery.mailId, arrival.mailId));
    assert.ok(copy);
    assert.equal(copy.state, "held");
    assert.equal(copy.matchingRules.length, MAX_FORWARD_RULES);
    assert.equal(t.calls(), 1);
    const database = t.env.DB;
    let queries = 0;
    t.env.DB = new Proxy(database, {
      get(target, property) {
        if (property === "prepare")
          return (text: string) => {
            queries++;
            const query = target.prepare(text);
            return new Proxy(query, {
              get(statement, key) {
                if (key === "bind")
                  return (...values: unknown[]) => {
                    assert.ok(values.length <= 100);
                    return statement.bind(...values);
                  };
                const value = Reflect.get(statement, key, statement);
                return typeof value === "function" ? value.bind(statement) : value;
              },
            });
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const proof = await prepareForwardDeliveryAuthority(t.env, copy);
    assert.ok(queries <= 10, `proof used ${queries} queries`);
    const updated = await createDb(t.env.DB)
      .update(forwardDelivery)
      .set({ reason: "all_rules_proved" })
      .where(and(eq(forwardDelivery.id, copy.id), proof))
      .returning();
    assert.equal(updated.length, 1);
  } finally {
    await t.dispose();
  }
});
