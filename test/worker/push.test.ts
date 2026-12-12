import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { recordingTransport, testPushDevice, verifyVapid } from "../support/web-push.ts";
import {
  findPushSubscription,
  getPushStatus,
  listDevPushes,
  PUSH_SUBSCRIPTION_LIMIT,
  pushPayloadSchema,
  putPushSubscription,
} from "../../src/core/contracts/push.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox, member, pushSubscription } from "../../src/worker/db/schema/index.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import { consumeDeadMailJobs, consumeMailJobs } from "../../src/worker/mail-jobs.ts";
import { operatorStatements } from "../../src/worker/operator-restrictions.ts";
import { PUSH_TTL_SECONDS } from "../../src/worker/push.ts";
import { reconcileStatements } from "../../src/worker/restore-replay.ts";
import { base64UrlEncode, generateVapidKeys } from "../../src/worker/web-push.ts";

const encoder = new TextEncoder();
const SUBJECT = "Quarterly planning notes";
const SENDER_NAME = "Remote Person";
const SENDER = "person@remote.example.test";
const BODY = "Private body text that must stay in the mailbox.";

type Fixture = Awaited<ReturnType<typeof createTestApp>>;

async function account(t: Fixture, email: string) {
  const { cookie } = await t.signUp(email);
  const me = (await (await t.request("/api/me", { cookie })).json()) as { user: { id: string } };
  const [row] = await createDb(t.env.DB)
    .select({ organizationId: member.organizationId })
    .from(member)
    .where(eq(member.userId, me.user.id));
  return { cookie, userId: me.user.id, organizationId: row!.organizationId };
}

async function setup(overrides: Partial<AppBindings> = {}) {
  const t = await createTestApp(overrides);
  return finishFixtureSetup(t, async () => {
    const owner = await account(t, `push-owner-${crypto.randomUUID()}@example.test`);
    const db = createDb(t.env.DB);
    const [box] = await db
      .select()
      .from(mailbox)
      .where(eq(mailbox.organizationId, owner.organizationId));
    assert.ok(box);
    /** One outside message through the email handler. Without a queue binding
     * its post-processing runs in the invocation; the returned work is awaited. */
    async function deliver(subject = SUBJECT) {
      const bytes = encoder.encode(
        [
          `From: ${SENDER_NAME} <${SENDER}>`,
          `To: ${box!.address}`,
          `Subject: ${subject}`,
          `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          BODY,
          "",
        ].join("\r\n"),
      );
      const pending: Promise<unknown>[] = [];
      const receipt = await receiveInbound(
        {
          from: SENDER,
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
        { log: t.log },
      );
      assert.ok(receipt);
      await Promise.all(pending);
      return receipt.mailId;
    }
    const put = (cookie: string | undefined, body: unknown) =>
      t.request("/api/push/subscription", { method: "PUT", cookie, body: JSON.stringify(body) });
    async function subscribe(cookie: string, host?: string) {
      const device = await testPushDevice(host);
      const response = await put(cookie, device.input);
      assert.equal(response.status, 200, await response.clone().text());
      return {
        ...device,
        id: putPushSubscription.response.parse(await response.json()).subscription.id,
      };
    }
    const lookup = async (cookie: string, endpoint: string) =>
      findPushSubscription.response.parse(
        await (
          await t.request("/api/push/subscription/lookup", {
            method: "POST",
            cookie,
            body: JSON.stringify({ endpoint }),
          })
        ).json(),
      ).subscription;
    const rows = () => db.select().from(pushSubscription);
    /** Adds a second account to the owner's workspace as a member. */
    async function teammate() {
      const person = await account(t, `push-teammate-${crypto.randomUUID()}@example.test`);
      const membership = crypto.randomUUID();
      await db.insert(member).values({
        id: membership,
        organizationId: owner.organizationId,
        userId: person.userId,
        role: "member",
        createdAt: new Date(),
      });
      return { ...person, membership };
    }
    return { t, db, owner, box, deliver, put, subscribe, lookup, rows, teammate };
  });
}

/** No log line may carry an endpoint, a key, a sender or a subject. */
function assertLogsClean(t: Fixture, secrets: string[]) {
  const text = JSON.stringify(t.logs);
  for (const secret of [SUBJECT, SENDER_NAME, SENDER, BODY, ...secrets])
    assert.equal(text.includes(secret), false, `logs contain ${secret}`);
}

test("a person subscribes, reads and removes only their own browser", async () => {
  const f = await setup();
  try {
    const stranger = await account(f.t, `push-stranger-${crypto.randomUUID()}@example.test`);
    assert.equal((await f.t.request("/api/push")).status, 401);
    assert.equal((await f.put(undefined, (await testPushDevice()).input)).status, 401);
    assert.equal(
      (await f.t.request("/api/push/subscription/lookup", { method: "POST", body: "{}" })).status,
      401,
    );
    assert.equal(
      (await f.t.request("/api/push/subscription/any", { method: "DELETE" })).status,
      401,
    );

    const status = getPushStatus.response.parse(
      await (await f.t.request("/api/push", { cookie: f.owner.cookie })).json(),
    );
    assert.equal(status.available, true);
    assert.match(status.publicKey ?? "", /^B[\w-]{86}$/, "a locally generated key");

    const device = await testPushDevice();
    const saved = await f.put(f.owner.cookie, device.input);
    assert.equal(saved.status, 200);
    const body = (await saved.json()) as { subscription: Record<string, unknown> };
    assert.deepEqual(Object.keys(body.subscription).sort(), ["createdAt", "id", "lastSuccessAt"]);
    assert.equal(JSON.stringify(body).includes(device.input.auth), false);
    const id = String(body.subscription.id);
    // The same browser again keeps its record.
    const again = putPushSubscription.response.parse(
      await (await f.put(f.owner.cookie, device.input)).json(),
    );
    assert.equal(again.subscription.id, id);
    assert.equal((await f.rows()).length, 1);
    assert.equal((await f.rows())[0]!.userId, f.owner.userId);

    assert.equal((await f.lookup(f.owner.cookie, device.input.endpoint))?.id, id);
    // Another account cannot read it, even knowing the endpoint, or remove it.
    assert.equal(await f.lookup(stranger.cookie, device.input.endpoint), null);
    const foreign = await f.t.request(`/api/push/subscription/${id}`, {
      method: "DELETE",
      cookie: stranger.cookie,
    });
    assert.equal(foreign.status, 404);
    assert.equal((await f.rows()).length, 1);

    const removed = await f.t.request(`/api/push/subscription/${id}`, {
      method: "DELETE",
      cookie: f.owner.cookie,
    });
    assert.equal(removed.status, 200);
    assert.equal((await f.rows()).length, 0);
    assert.equal(
      (
        await f.t.request(`/api/push/subscription/${id}`, {
          method: "DELETE",
          cookie: f.owner.cookie,
        })
      ).status,
      404,
    );
    assertLogsClean(f.t, [device.input.endpoint, device.input.p256dh, device.input.auth]);
  } finally {
    await f.t.dispose();
  }
});

test("only known push services and well-formed keys are stored", async () => {
  const f = await setup();
  try {
    const device = await testPushDevice();
    for (const host of [
      "fcm.googleapis.com",
      "updates.push.services.mozilla.com",
      "web.push.apple.com",
      "wns2-am3p.notify.windows.com",
    ])
      await f.subscribe(f.owner.cookie, host);
    assert.equal((await f.rows()).length, 4);
    for (const endpoint of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com.attacker.example/fcm/send/abc",
      "https://attacker.example/push",
      "https://127.0.0.1/push",
      "https://app.test/api/me",
    ]) {
      const response = await f.put(f.owner.cookie, { ...device.input, endpoint });
      assert.equal(response.status, 422, endpoint);
    }
    // The right shape, but not a point on the curve.
    const offCurve = base64UrlEncode(Uint8Array.of(4, ...new Uint8Array(64).fill(1)));
    for (const bad of [
      { ...device.input, p256dh: "A".repeat(87) },
      { ...device.input, p256dh: offCurve },
      { ...device.input, auth: "short" },
      { ...device.input, p256dh: `${device.input.p256dh.slice(0, 80)}+++++++` },
      { endpoint: device.input.endpoint },
      { ...device.input, extra: true },
    ])
      assert.equal((await f.put(f.owner.cookie, bad)).status, 422);
    assert.equal((await f.rows()).length, 4);
  } finally {
    await f.t.dispose();
  }
});

test("an account keeps at most the cap; the longest unreached goes, and a browser follows its last account", async () => {
  const f = await setup();
  try {
    const now = Date.now();
    const devices = [];
    for (let index = 0; index < PUSH_SUBSCRIPTION_LIMIT; index++) {
      const device = await f.subscribe(f.owner.cookie);
      // Distinct ages: the first subscribed is the oldest.
      await f.db
        .update(pushSubscription)
        .set({ createdAt: now - (PUSH_SUBSCRIPTION_LIMIT - index) * 60_000 })
        .where(eq(pushSubscription.id, device.id));
      devices.push(device);
    }
    // The oldest was reached recently, so the second oldest is the stale one.
    await f.db
      .update(pushSubscription)
      .set({ lastSuccessAt: now })
      .where(eq(pushSubscription.id, devices[0]!.id));
    const extra = await f.subscribe(f.owner.cookie);
    const kept = (await f.rows()).map((row) => row.id);
    assert.equal(kept.length, PUSH_SUBSCRIPTION_LIMIT);
    assert.ok(kept.includes(extra.id));
    assert.ok(kept.includes(devices[0]!.id));
    assert.equal(kept.includes(devices[1]!.id), false);

    // Another account turning notifications on in the same browser takes it over.
    const next = await account(f.t, `push-next-${crypto.randomUUID()}@example.test`);
    const moved = await f.put(next.cookie, extra.input);
    assert.equal(moved.status, 200);
    const record = putPushSubscription.response.parse(await moved.json()).subscription;
    assert.notEqual(record.id, extra.id);
    assert.equal(await f.lookup(f.owner.cookie, extra.input.endpoint), null);
    assert.equal((await f.lookup(next.cookie, extra.input.endpoint))?.id, record.id);
    assert.equal(
      (
        await f.t.request(`/api/push/subscription/${extra.id}`, {
          method: "DELETE",
          cookie: f.owner.cookie,
        })
      ).status,
      404,
    );
  } finally {
    await f.t.dispose();
  }
});

test("new Inbox mail reaches subscribed devices with sender, subject and a link, encrypted", async () => {
  const push = recordingTransport();
  const f = await setup({ pushTransport: push.transport });
  try {
    const device = await f.subscribe(f.owner.cookie);
    const mailId = await f.deliver();
    assert.equal(push.requests.length, 1);
    const request = push.requests[0]!;
    assert.equal(request.endpoint, device.input.endpoint);
    assert.equal(request.headers.TTL, String(PUSH_TTL_SECONDS));
    assert.equal(request.headers.Urgency, "normal");
    assert.match(request.headers.Topic!, /^[\w-]{32}$/);
    assert.equal(request.headers["Content-Encoding"], "aes128gcm");
    const vapid = await verifyVapid(request.headers.Authorization!);
    assert.equal(vapid.valid, true);
    assert.equal(vapid.claims.aud, "https://fcm.googleapis.com");
    const status = getPushStatus.response.parse(
      await (await f.t.request("/api/push", { cookie: f.owner.cookie })).json(),
    );
    assert.equal(vapid.publicKey, status.publicKey);
    // The body is ciphertext; only the device reads it.
    const wire = new TextDecoder().decode(request.body);
    for (const secret of [SUBJECT, SENDER_NAME, mailId]) assert.equal(wire.includes(secret), false);
    const payload = pushPayloadSchema.parse(JSON.parse(await device.decrypt(request.body)));
    assert.deepEqual(payload, {
      v: 1,
      title: SENDER_NAME,
      body: SUBJECT,
      url: `/app?workspace=${f.owner.organizationId}&mail=${mailId}`,
      tag: mailId,
    });
    assert.equal(JSON.stringify(payload).includes("Private body"), false);
    const [row] = await f.rows();
    assert.ok(row!.lastSuccessAt, "the delivery is recorded");
    const sent = f.t.logs.find((record) => record.event === "push.sent");
    assert.deepEqual(
      { delivered: sent?.delivered, removed: sent?.removed, failed: sent?.failed },
      { delivered: 1, removed: 0, failed: 0 },
    );
    assertLogsClean(f.t, [device.input.endpoint, device.input.p256dh, device.input.auth]);

    // A second message gets its own topic, so neither replaces the other.
    await f.deliver("Another subject");
    assert.equal(push.requests.length, 2);
    assert.notEqual(push.requests[1]!.headers.Topic, request.headers.Topic);
  } finally {
    await f.t.dispose();
  }
});

test("a gone subscription is removed; other failures keep it and never fail the arrival", async () => {
  let status = 410;
  const push = recordingTransport(() => status);
  const f = await setup({ pushTransport: push.transport });
  try {
    const gone = await f.subscribe(f.owner.cookie);
    const first = await f.deliver();
    assert.equal(push.requests.length, 1);
    assert.equal((await f.rows()).length, 0, "410 removes the subscription");
    assert.equal(await f.lookup(f.owner.cookie, gone.input.endpoint), null);
    const [stored] = await f.db.select().from(mail).where(eq(mail.id, first));
    assert.equal(stored?.folder, "inbox");

    status = 404;
    await f.subscribe(f.owner.cookie);
    await f.deliver();
    assert.equal((await f.rows()).length, 0, "404 removes the subscription");

    status = 503;
    const kept = await f.subscribe(f.owner.cookie);
    await f.deliver();
    assert.equal((await f.rows()).length, 1, "a push service outage keeps it");
    assert.equal((await f.rows())[0]!.lastSuccessAt, null);
    const failed = f.t.logs.find((record) => record.event === "push.send_failed");
    assert.equal(failed?.level, "warn");
    assert.deepEqual(failed?.statuses, [503]);

    // A rejected signature needs the operator, so it is an error.
    status = 403;
    await f.deliver();
    assert.equal(
      f.t.logs.find((record) => record.event === "push.signature_rejected")?.level,
      "error",
    );
    assert.equal((await f.rows()).length, 1);
    assertLogsClean(f.t, [kept.input.endpoint, gone.input.endpoint]);
  } finally {
    await f.t.dispose();
  }
});

test("an endpoint outside the allowlist is refused again when sending, and dropped", async () => {
  const push = recordingTransport();
  const f = await setup({ pushTransport: push.transport });
  try {
    const device = await f.subscribe(f.owner.cookie);
    // As if a row predated the allowlist or was written around the route.
    await f.db
      .update(pushSubscription)
      .set({ endpoint: "https://internal.attacker.example/collect" })
      .where(eq(pushSubscription.id, device.id));
    await f.deliver();
    assert.equal(push.requests.length, 0, "no request leaves for an unknown host");
    assert.equal((await f.rows()).length, 0);
  } finally {
    await f.t.dispose();
  }
});

test("spam, a removed member and a suspended account are not notified; current members are", async () => {
  const push = recordingTransport();
  const f = await setup({ pushTransport: push.transport });
  try {
    const mate = await f.teammate();
    const outsider = await account(f.t, `push-outsider-${crypto.randomUUID()}@example.test`);
    const ownerDevice = await f.subscribe(f.owner.cookie);
    const mateDevice = await f.subscribe(mate.cookie);
    await f.subscribe(outsider.cookie);

    await f.deliver();
    assert.deepEqual(
      push.requests.map((request) => request.endpoint).sort(),
      [ownerDevice.input.endpoint, mateDevice.input.endpoint].sort(),
      "both members, and nobody outside the workspace",
    );

    // Membership is read when sending: the subscription stays, the workspace goes quiet.
    await f.db.delete(member).where(eq(member.id, mate.membership));
    push.requests.length = 0;
    await f.deliver();
    assert.deepEqual(
      push.requests.map((request) => request.endpoint),
      [ownerDevice.input.endpoint],
    );
    assert.equal((await f.rows()).length, 3);

    // The spam verdict is settled before anything is announced.
    f.t.env.AI = {
      async run() {
        return { answers: { spam: { choice: "spam", probabilities: { spam: 0.99 } } } };
      },
    } as unknown as NonNullable<AppBindings["AI"]>;
    push.requests.length = 0;
    const spam = await f.deliver("Win a prize");
    const [stored] = await f.db.select().from(mail).where(eq(mail.id, spam));
    assert.equal(stored?.folder, "spam");
    assert.equal(push.requests.length, 0);
    f.t.env.AI = undefined;

    // A suspended account hears nothing, even with its subscription stored.
    await f.db.insert(pushSubscription).values({
      id: crypto.randomUUID(),
      userId: f.owner.userId,
      endpoint: "https://fcm.googleapis.com/push/kept-through-suspension",
      p256dh: ownerDevice.input.p256dh,
      auth: ownerDevice.input.auth,
      createdAt: Date.now(),
    });
    push.requests.length = 0;
    await f.deliver();
    assert.equal(push.requests.length, 2, "both of the owner's devices, before the suspension");
    push.requests.length = 0;
    await f.t.env.DB.batch(
      operatorStatements("suspend-account", {
        subjectId: f.owner.userId,
        reason: "ticket 12: push suspension test",
        now: Date.now(),
        id: crypto.randomUUID(),
      }).map((statement) => f.t.env.DB.prepare(statement.sql).bind(...statement.params)),
    );
    await f.deliver();
    assert.equal(push.requests.length, 0);
  } finally {
    await f.t.dispose();
  }
});

test("mail that is not new Inbox mail announces nothing", async () => {
  const push = recordingTransport();
  const f = await setup({ pushTransport: push.transport });
  try {
    await f.subscribe(f.owner.cookie);
    const { notifyNewMail } = await import("../../src/worker/push.ts");
    const mailId = await f.deliver();
    assert.equal(push.requests.length, 1);
    // The same message as an import, a sent copy or trashed.
    for (const change of [
      { source: "import" },
      { originFolder: "sent" as const, folder: "sent" as const },
      { folder: "trash" as const },
      { spamVerdict: "spam" as const },
    ]) {
      await f.db
        .update(mail)
        .set({
          source: "inbound",
          originFolder: "inbox",
          folder: "inbox",
          spamVerdict: "unknown",
          ...change,
        })
        .where(eq(mail.id, mailId));
      await notifyNewMail(f.t.env, f.owner.organizationId, mailId, f.t.log);
      assert.equal(push.requests.length, 1, JSON.stringify(change));
    }
    // Another workspace's id never matches the message.
    await f.db
      .update(mail)
      .set({ source: "inbound", originFolder: "inbox", folder: "inbox", spamVerdict: "unknown" })
      .where(eq(mail.id, mailId));
    await notifyNewMail(f.t.env, "another-workspace", mailId, f.t.log);
    assert.equal(push.requests.length, 1);
  } finally {
    await f.t.dispose();
  }
});

function queueOf() {
  const sent: unknown[] = [];
  return {
    sent,
    queue: {
      async send(body: unknown) {
        sent.push(JSON.parse(JSON.stringify(body)));
        return {};
      },
    } as unknown as NonNullable<AppBindings["MAIL_JOBS"]>,
  };
}
function batchOf(bodies: unknown[], attempts = 1) {
  const outcomes: { acked: boolean; retry?: number }[] = bodies.map(() => ({ acked: false }));
  return {
    outcomes,
    batch: {
      queue: "senlo-mail-jobs-development",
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
      retryAll() {},
      ackAll() {},
    } as unknown as MessageBatch<unknown>,
  };
}

test("the mail job succeeds when the push fails, and a repeated job notifies once", async () => {
  const queue = queueOf();
  let broken = true;
  const requests: string[] = [];
  const f = await setup({
    MAIL_JOBS: queue.queue,
    pushTransport: async (request) => {
      requests.push(request.endpoint);
      if (broken) throw new Error(`connect failed: ${request.endpoint}`);
      return 201;
    },
  });
  try {
    f.t.env.AI = {
      async run() {
        return { answers: { spam: { choice: "not_spam", probabilities: { not_spam: 0.99 } } } };
      },
    } as unknown as NonNullable<AppBindings["AI"]>;
    const device = await f.subscribe(f.owner.cookie);
    const first = await f.deliver();
    assert.equal(requests.length, 0, "the email handler only enqueues");
    const job = batchOf(queue.sent);
    await consumeMailJobs(job.batch, f.t.env, f.t.log);
    assert.deepEqual(job.outcomes, [{ acked: true }], "no retry for a failed push");
    assert.equal(requests.length, 1);
    assert.equal((await f.rows()).length, 1);
    const [stored] = await f.db.select().from(mail).where(eq(mail.id, first));
    assert.equal(stored?.classificationModel, "clef-flash");
    assert.ok(f.t.logs.some((record) => record.event === "push.send_failed"));
    assert.equal(
      f.t.logs.some((record) => record.event === "mail.job_retry"),
      false,
    );

    // At-least-once delivery: the same job again finds the message classified.
    broken = false;
    const again = batchOf(queue.sent, 2);
    await consumeMailJobs(again.batch, f.t.env, f.t.log);
    assert.deepEqual(again.outcomes, [{ acked: true }]);
    assert.equal(requests.length, 1, "no second notification");

    // A database failure inside the notification is also contained.
    const db = f.t.env.DB;
    const failing = {
      ...f.t.env,
      DB: new Proxy(db, {
        get(target, key) {
          if (key === "batch")
            return (statements: D1PreparedStatement[]) => {
              // Only the notification reads recipients this way.
              throw new Error(`d1 unavailable (${statements.length})`);
            };
          const value = Reflect.get(target, key) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    } as AppBindings;
    const { notifyNewMail } = await import("../../src/worker/push.ts");
    await notifyNewMail(failing, f.owner.organizationId, first, f.t.log);
    assert.ok(f.t.logs.some((record) => record.event === "push.notify_failed"));
    assertLogsClean(f.t, [device.input.endpoint]);
  } finally {
    await f.t.dispose();
  }
});

test("an arrival whose categorisation never finishes is announced from the dead-letter queue", async () => {
  const queue = queueOf();
  const push = recordingTransport();
  const f = await setup({ MAIL_JOBS: queue.queue, pushTransport: push.transport });
  try {
    f.t.env.AI = {
      async run() {
        throw new Error("model unavailable");
      },
    } as unknown as NonNullable<AppBindings["AI"]>;
    await f.subscribe(f.owner.cookie);
    await f.deliver();
    const job = batchOf(queue.sent, 2);
    await consumeMailJobs(job.batch, f.t.env, f.t.log);
    assert.deepEqual(job.outcomes, [{ acked: false, retry: 60 }]);
    assert.equal(push.requests.length, 0, "nothing while the spam decision is still retried");
    const dead = batchOf(queue.sent, 4);
    await consumeDeadMailJobs(dead.batch, f.t.log, f.t.env);
    assert.deepEqual(dead.outcomes, [{ acked: true }]);
    assert.equal(push.requests.length, 1);
  } finally {
    await f.t.dispose();
  }
});

test("without a key pair notifications are closed: unavailable, refused and never sent", async () => {
  const push = recordingTransport();
  const f = await setup({ pushTransport: push.transport });
  try {
    const stored = await f.subscribe(f.owner.cookie);
    // A hosted environment with no `webPush` setting and no secret.
    f.t.env.APP_ENV = "production";
    const response = await f.t.request("/api/push", { cookie: f.owner.cookie });
    assert.equal(response.status, 200);
    assert.deepEqual(getPushStatus.response.parse(await response.json()), {
      available: false,
      publicKey: null,
    });
    const refused = await f.put(f.owner.cookie, (await testPushDevice()).input);
    assert.equal(refused.status, 503);
    assert.equal(((await refused.json()) as { error: { code: string } }).error.code, "unavailable");
    // Half a configuration is still closed.
    f.t.env.WEB_PUSH_PUBLIC_KEY = (await generateVapidKeys()).publicKey;
    assert.equal((await f.put(f.owner.cookie, (await testPushDevice()).input)).status, 503);
    await f.deliver();
    assert.equal(push.requests.length, 0, "nothing is sent, even to a stored subscription");
    assert.equal(
      f.t.logs.some((record) => String(record.event).startsWith("push.")),
      false,
    );
    // A person can still see and remove what is stored.
    assert.equal((await f.lookup(f.owner.cookie, stored.input.endpoint))?.id, stored.id);
    assert.equal(
      (
        await f.t.request(`/api/push/subscription/${stored.id}`, {
          method: "DELETE",
          cookie: f.owner.cookie,
        })
      ).status,
      200,
    );
    assert.equal(
      (await f.t.request("/api/dev/push", { cookie: f.owner.cookie })).status,
      404,
      "the development capture does not exist in a hosted environment",
    );
  } finally {
    await f.t.dispose();
  }
});

test("a hosted environment with its key pair signs with it and calls the push service", async () => {
  const push = recordingTransport();
  const keys = await generateVapidKeys();
  const f = await setup({ pushTransport: push.transport });
  try {
    const device = await f.subscribe(f.owner.cookie);
    Object.assign(f.t.env, {
      APP_ENV: "production",
      WEB_PUSH_PUBLIC_KEY: keys.publicKey,
      WEB_PUSH_PRIVATE_KEY: keys.privateKey,
    });
    assert.deepEqual(
      getPushStatus.response.parse(
        await (await f.t.request("/api/push", { cookie: f.owner.cookie })).json(),
      ),
      { available: true, publicKey: keys.publicKey },
    );
    await f.deliver();
    assert.equal(push.requests.length, 1);
    const vapid = await verifyVapid(push.requests[0]!.headers.Authorization!);
    assert.equal(vapid.valid, true);
    assert.equal(vapid.publicKey, keys.publicKey);
    assert.equal(vapid.claims.sub, "https://app.test");
    assert.ok(await device.decrypt(push.requests[0]!.body));

    // A broken signing key is the server's fault: nothing is sent, the operator
    // is told, and nobody loses their subscription over it.
    f.t.env.WEB_PUSH_PRIVATE_KEY = "not-a-private-key";
    await f.deliver();
    assert.equal(push.requests.length, 1);
    assert.equal((await f.rows()).length, 1);
    const rejected = f.t.logs.find((record) => record.event === "push.signature_rejected");
    assert.equal(rejected?.level, "error");
    assert.deepEqual(rejected?.statuses, ["unsigned"]);
  } finally {
    await f.t.dispose();
  }
});

test("development records notifications instead of sending, for the caller only", async () => {
  const f = await setup();
  try {
    const mate = await f.teammate();
    const device = await f.subscribe(f.owner.cookie);
    await f.subscribe(mate.cookie);
    const mailId = await f.deliver();
    const list = async (cookie: string) =>
      listDevPushes.response.parse(await (await f.t.request("/api/dev/push", { cookie })).json())
        .notifications;
    assert.equal((await f.t.request("/api/dev/push")).status, 401);
    const mine = await list(f.owner.cookie);
    assert.equal(mine.length, 1);
    assert.equal(mine[0]!.subscriptionId, device.id);
    assert.equal(mine[0]!.payload.title, SENDER_NAME);
    assert.equal(mine[0]!.payload.body, SUBJECT);
    assert.equal(mine[0]!.payload.tag, mailId);
    assert.equal(mine[0]!.ttl, PUSH_TTL_SECONDS);
    assert.equal((await list(mate.cookie)).length, 1);
    const outsider = await account(f.t, `push-dev-${crypto.randomUUID()}@example.test`);
    assert.deepEqual(await list(outsider.cookie), []);
    assert.ok((await f.rows()).every((row) => row.lastSuccessAt !== null));
  } finally {
    await f.t.dispose();
  }
});

test("deleting the account or restoring a backup leaves no subscription behind", async () => {
  const f = await setup();
  try {
    const other = await account(f.t, `push-keep-${crypto.randomUUID()}@example.test`);
    await f.subscribe(f.owner.cookie);
    await f.subscribe(f.owner.cookie);
    const kept = await f.subscribe(other.cookie);
    // Account erasure ends with this statement; subscriptions go with the user row.
    await f.t.env.DB.prepare("DELETE FROM user WHERE id=?").bind(f.owner.userId).run();
    assert.deepEqual(
      (await f.rows()).map((row) => row.id),
      [kept.id],
    );
    // After a restore everyone signs in again and turns notifications back on.
    await f.t.env.DB.batch(
      reconcileStatements(Date.now()).map((statement) =>
        f.t.env.DB.prepare(statement.sql).bind(...statement.params),
      ),
    );
    assert.equal((await f.rows()).length, 0);
  } finally {
    await f.t.dispose();
  }
});
