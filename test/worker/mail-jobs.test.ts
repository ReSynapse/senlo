import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  forwardDelivery,
  forwardDestination,
  forwardRule,
  mail,
  mailbox,
} from "../../src/worker/db/schema/index.ts";
import { forwardConditionsSchema } from "../../src/core/contracts/mail-forwarding.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import {
  consumeDeadMailJobs,
  consumeMailJobs,
  mailJobRetryDelay,
  type MailJob,
} from "../../src/worker/mail-jobs.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { createLogger, type LogFields } from "../../src/worker/observability/log.ts";

const encoder = new TextEncoder();

function fakeQueue(options: { fail?: boolean } = {}) {
  const sent: unknown[] = [];
  return {
    sent,
    queue: {
      async send(body: unknown) {
        if (options.fail) throw new Error("queue unavailable");
        // Queues serialise JSON bodies; a consumer never sees the producer's object.
        sent.push(JSON.parse(JSON.stringify(body)));
        return {};
      },
      async sendBatch() {
        return {};
      },
      async metrics() {
        return { backlogCount: 0, backlogBytes: 0 };
      },
    } as unknown as NonNullable<AppBindings["MAIL_JOBS"]>,
  };
}

function batch(bodies: unknown[], attempts = 1, queue = "senlo-mail-jobs-development") {
  const outcomes: { acked: boolean; retry?: number }[] = bodies.map(() => ({ acked: false }));
  return {
    outcomes,
    batch: {
      queue,
      metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
      messages: bodies.map((body, index) => ({
        id: `message-${index}`,
        timestamp: new Date(),
        body,
        attempts,
        ack() {
          outcomes[index]!.acked = true;
        },
        retry(options?: { delaySeconds?: number }) {
          outcomes[index]!.retry = options?.delaySeconds ?? 0;
        },
      })),
      ackAll() {
        for (const outcome of outcomes) outcome.acked = true;
      },
      retryAll(options?: { delaySeconds?: number }) {
        for (const outcome of outcomes) outcome.retry = options?.delaySeconds ?? 0;
      },
    } as unknown as MessageBatch<unknown>,
  };
}

async function setup(queue?: ReturnType<typeof fakeQueue>) {
  const t = await createTestApp(queue ? { MAIL_JOBS: queue.queue } : {});
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("mail-jobs-owner@example.test");
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { id: string }[] };
    const db = createDb(t.env.DB),
      [box] = await db.select().from(mailbox).where(eq(mailbox.id, mailboxes[0]!.id));
    assert.ok(box);
    let calls = 0,
      failing = false;
    t.env.AI = {
      async run() {
        calls++;
        if (failing) throw new Error("model unavailable");
        return { answers: { spam: { choice: "not_spam", probabilities: { not_spam: 0.99 } } } };
      },
    } as unknown as NonNullable<AppBindings["AI"]>;
    const logs: LogFields[] = [];
    const log = createLogger({}, { sink: (_, record) => logs.push(record) });
    async function deliver() {
      const bytes = encoder.encode(
        [
          "From: Remote <person@remote.example.test>",
          `To: ${box!.address}`,
          "Subject: Queue hand-off",
          `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Private queue body.",
          "",
        ].join("\r\n"),
      );
      const pending: Promise<unknown>[] = [];
      const receipt = await receiveInbound(
        {
          from: "person@remote.example.test",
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
        { log },
      );
      assert.ok(receipt);
      return { receipt, pending };
    }
    const read = async (id: string) =>
      (await db.select().from(mail).where(eq(mail.id, id)).limit(1))[0]!;
    return {
      t,
      db,
      box,
      owner,
      log,
      logs,
      deliver,
      read,
      calls: () => calls,
      fail(next: boolean) {
        failing = next;
      },
    };
  });
}

test("arrival hands categorisation to the queue; a repeated message is harmless", async () => {
  const queue = fakeQueue();
  const f = await setup(queue);
  try {
    const { receipt, pending } = await f.deliver();
    await Promise.all(pending);
    assert.equal(f.calls(), 0, "the email handler does no model work itself");
    assert.deepEqual(queue.sent, [
      {
        kind: "inbound",
        organizationId: f.box.organizationId,
        mailId: receipt.mailId,
        extractionIds: [],
        awaitingCategory: false,
      },
    ]);
    const first = batch(queue.sent);
    await consumeMailJobs(first.batch, f.t.env, f.log);
    assert.deepEqual(first.outcomes, [{ acked: true }]);
    assert.equal(f.calls(), 1);
    assert.equal((await f.read(receipt.mailId)).classificationModel, "clef-flash");
    // At-least-once delivery: the same job again changes nothing and costs nothing.
    const again = batch(queue.sent, 2);
    await consumeMailJobs(again.batch, f.t.env, f.log);
    assert.deepEqual(again.outcomes, [{ acked: true }]);
    assert.equal(f.calls(), 1);
  } finally {
    await f.t.dispose();
  }
});

test("failures retry with backoff; malformed and dead-lettered jobs log without content", async () => {
  const queue = fakeQueue();
  const f = await setup(queue);
  try {
    const { receipt } = await f.deliver();
    f.fail(true);
    const failing = batch(queue.sent, 2);
    await consumeMailJobs(failing.batch, f.t.env, f.log);
    assert.deepEqual(failing.outcomes, [{ acked: false, retry: 60 }]);
    assert.equal(mailJobRetryDelay(1), 30);
    assert.equal(mailJobRetryDelay(10), 600);
    assert.equal((await f.read(receipt.mailId)).folder, "inbox", "failure fails open");
    const invalid = batch([{ kind: "inbound", mailId: "x" }, "not json"]);
    await consumeMailJobs(invalid.batch, f.t.env, f.log);
    assert.deepEqual(invalid.outcomes, [{ acked: true }, { acked: true }]);
    const dead = batch(queue.sent, 4, "senlo-mail-jobs-dlq-development");
    await consumeDeadMailJobs(dead.batch, f.log);
    assert.deepEqual(dead.outcomes, [{ acked: true }]);
    const events = f.logs.map((record) => [record.level, record.event]);
    assert.ok(events.some(([level, event]) => level === "warn" && event === "mail.job_retry"));
    assert.ok(events.some(([level, event]) => level === "error" && event === "mail.job_invalid"));
    assert.ok(
      events.some(([level, event]) => level === "error" && event === "mail.job_dead_lettered"),
    );
    const text = JSON.stringify(f.logs);
    for (const secret of ["Private queue body", "Queue hand-off", "person@remote.example.test"])
      assert.equal(text.includes(secret), false, secret);
  } finally {
    await f.t.dispose();
  }
});

test("a failed queue send falls back to in-invocation processing", async () => {
  const queue = fakeQueue({ fail: true });
  const f = await setup(queue);
  try {
    const { receipt, pending } = await f.deliver();
    await Promise.all(pending);
    assert.equal(f.calls(), 1);
    assert.equal((await f.read(receipt.mailId)).classificationModel, "clef-flash");
    assert.ok(f.logs.some((record) => record.event === "mail.job_enqueue_failed"));
  } finally {
    await f.t.dispose();
  }
});

test("releasing a held forward copy enqueues its delivery instead of waiting for the cron", async () => {
  const queue = fakeQueue();
  const f = await setup(queue);
  try {
    const now = Date.now(),
      destinationId = crypto.randomUUID();
    await f.db.insert(forwardDestination).values({
      id: destinationId,
      organizationId: f.box.organizationId,
      address: "archive@external.example.test",
      state: "verified",
      revision: 1,
      expiresAt: now,
      sentAt: now,
      verifiedAt: now,
      createdAt: now,
    });
    await f.db.insert(forwardRule).values({
      id: crypto.randomUUID(),
      organizationId: f.box.organizationId,
      mailboxId: f.box.id,
      destinationId,
      name: "Everything",
      enabled: true,
      conditions: forwardConditionsSchema.parse({}),
      createdAt: now,
    });
    const { receipt } = await f.deliver();
    const [held] = await f.db
      .select()
      .from(forwardDelivery)
      .where(eq(forwardDelivery.mailId, receipt.mailId));
    assert.equal(held?.state, "held");
    const response = await f.t.request(`/api/mail-forwarding/deliveries/${held.id}/review`, {
      method: "POST",
      cookie: f.owner.cookie,
      body: JSON.stringify({ revision: held.revision, decision: "release" }),
    });
    assert.equal(response.status, 200);
    const forward = queue.sent.filter((job) => (job as MailJob).kind === "forward") as Extract<
      MailJob,
      { kind: "forward" }
    >[];
    assert.deepEqual(forward, [
      { kind: "forward", organizationId: f.box.organizationId, deliveryIds: [held.id] },
    ]);
  } finally {
    await f.t.dispose();
  }
});
