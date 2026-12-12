import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  category,
  forwardDelivery,
  forwardDestination,
  forwardRule,
  mail,
  mailAttachment,
  mailbox,
  mailOriginal,
  member,
} from "../../src/worker/db/schema/index.ts";
import { setMailSpam } from "../../src/core/contracts/mail-spam.ts";
import { mailPage } from "../../src/core/contracts/mail.ts";
import { canRetryForwardDelivery } from "../../src/core/mail-forwarding.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import { originalBytes } from "../../src/worker/mail-transfer.ts";
import { matchingForwardDestinations } from "../../src/worker/mail-forwarding.ts";
import { forwardEnqueueStatements } from "../../src/worker/forward-enqueue.ts";
import { setSpamVerdict } from "../../src/worker/mail-spam.ts";
import {
  ownedForwardDelivery,
  processForwardDeliveries,
  resolveUnknownForwardDelivery,
  retryForwardDelivery,
  reviewHeldForwardDelivery,
} from "../../src/worker/forward-delivery.ts";
import { ForwardRefusal, type ForwardTransport } from "../../src/worker/forward-transport.ts";

const encoder = new TextEncoder();
async function setup() {
  const t = await createTestApp(),
    owner = await t.signUp("spam-owner@example.test");
  const { mailboxes } = (await (
    await t.request("/api/mailboxes", { cookie: owner.cookie })
  ).json()) as { mailboxes: { id: string }[] };
  const db = createDb(t.env.DB),
    [box] = await db.select().from(mailbox).where(eq(mailbox.id, mailboxes[0]!.id));
  assert.ok(box);
  const [membership] = await db
    .select()
    .from(member)
    .where(eq(member.organizationId, box.organizationId));
  assert.ok(membership);
  const other = await t.signUp("spam-other@example.test"),
    destinationId = crypto.randomUUID(),
    now = Date.now();
  await db.insert(forwardDestination).values({
    id: destinationId,
    organizationId: box.organizationId,
    address: "archive@external.example.test",
    state: "verified",
    expiresAt: now + 86400000,
    sentAt: now,
    verifiedAt: now,
    createdAt: now,
  });
  await db.insert(forwardRule).values({
    id: crypto.randomUUID(),
    organizationId: box.organizationId,
    mailboxId: box.id,
    destinationId,
    name: "All future incoming",
    enabled: true,
    conditions: { fromContains: "", toContains: "", subjectContains: "", bodyContains: "" },
    createdAt: now,
  });
  function raw(id = crypto.randomUUID()) {
    return encoder.encode(
      [
        "From: Client <client@remote.example.test>",
        `To: ${box!.address}`,
        "Cc: colleague@remote.example.test",
        "Reply-To: replies@remote.example.test",
        "Subject: Urgent invoice — buy now is quoted in the agreement",
        `Message-ID: <${id}@remote.example.test>`,
        "In-Reply-To: <parent@remote.example.test>",
        "References: <root@remote.example.test> <parent@remote.example.test>",
        "X-Spam-Status: Yes, score=999",
        "X-Cf-Spam-Score: 999",
        "Authentication-Results: attacker.invalid; spf=fail; dkim=fail",
        "Date: Mon, 1 Jan 2024 09:30:00 +0000",
        "MIME-Version: 1.0",
        'Content-Type: multipart/mixed; boundary="spam-preservation"',
        "",
        "--spam-preservation",
        "Content-Type: text/plain; charset=utf-8",
        "",
        "A legitimate client invoice must remain readable.",
        "--spam-preservation",
        "Content-Type: application/octet-stream",
        'Content-Disposition: attachment; filename="proof.bin"',
        "Content-Transfer-Encoding: base64",
        "",
        "AAH//go=",
        "--spam-preservation--",
        "",
      ].join("\r\n"),
    );
  }
  async function deliver(bytes = raw(), release = true) {
    let rejected: string | null = null;
    const incoming: ForwardableEmailMessage & { canBeForwarded: boolean } = {
      from: "client@remote.example.test",
      to: box!.address,
      rawSize: bytes.length,
      raw: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      headers: new Headers({ "X-Spam-Status": "Yes", "X-Cf-Spam-Score": "999" }),
      canBeForwarded: false,
      setReject(reason) {
        rejected = reason;
      },
      forward: async () => ({ messageId: "not-used" }),
      reply: async () => ({ messageId: "not-used" }),
    };
    const receipt = await receiveInbound(
      incoming,
      t.env,
      { waitUntil() {} },
      { dispatchForwarding: false },
    );
    assert.equal(rejected, null);
    assert.ok(receipt);
    // These cases exercise spam fences on queued work; the unverified-sender hold
    // is released explicitly, as an administrator would.
    if (release)
      for (const id of receipt.deliveryIds) {
        const job = await ownedForwardDelivery(db, box!.organizationId, id);
        if (job.state === "held")
          await reviewHeldForwardDelivery(t.env, box!.organizationId, id, {
            revision: job.revision,
            decision: "release",
          });
      }
    return { ...receipt, bytes };
  }
  const read = async (id: string) => {
    const [row] = await db.select().from(mail).where(eq(mail.id, id));
    assert.ok(row);
    return row;
  };
  const classify = (
    id: string,
    verdict: "spam" | "not_spam",
    revision: number,
    cookie = owner.cookie,
  ) =>
    t.request(`/api/mail/${id}/spam`, {
      cookie,
      method: "POST",
      body: JSON.stringify({ verdict, revision }),
    });
  let sends = 0;
  const transport: ForwardTransport = {
    provider: "test",
    prepare: async () => {},
    send: async () => {
      sends++;
      return { messageId: "accepted-forward-receipt" };
    },
  };
  return {
    ...t,
    db,
    box,
    owner,
    other,
    membership,
    raw,
    read,
    deliver,
    classify,
    transport,
    get sends() {
      return sends;
    },
    job: (id: string) => ownedForwardDelivery(db, box.organizationId, id),
  };
}

test("live headers, subject heuristics and forwardability do not invent provider spam authority", async () => {
  const t = await setup();
  try {
    const received = await t.deliver(),
      row = await t.read(received.mailId);
    assert.equal(row.folder, "inbox");
    assert.equal(row.spamVerdict, "unknown");
    assert.equal(row.spamSource, "none");
    assert.equal(row.spamRevision, 0);
    assert.equal(row.spamClassifiedAt, null);
    const [original] = await t.db
      .select()
      .from(mailOriginal)
      .where(eq(mailOriginal.mailId, row.id));
    assert.deepEqual(await originalBytes(t.env, original!), received.bytes);
    assert.equal((await t.job(received.deliveryIds[0]!)).state, "pending");
    await processForwardDeliveries(t.env, {
      transport: t.transport,
      deliveryIds: received.deliveryIds,
    });
    assert.equal(t.sends, 1);
  } finally {
    await t.dispose();
  }
});

test("manual Spam retains exact content/files/thread/category, survives live replay and Trash restore, and never replays forwarding on Not spam", async () => {
  const t = await setup();
  try {
    const received = await t.deliver(),
      categoryId = crypto.randomUUID();
    await t.db
      .insert(category)
      .values({ id: categoryId, organizationId: t.box.organizationId, name: "Supplier invoices" });
    await t.db
      .update(mail)
      .set({
        categoryId,
        confidence: 87,
        classificationModel: "test-category",
        starred: true,
        unread: false,
      })
      .where(eq(mail.id, received.mailId));
    const before = await t.read(received.mailId),
      files = await t.db.select().from(mailAttachment).where(eq(mailAttachment.mailId, before.id)),
      originals = await t.db.select().from(mailOriginal).where(eq(mailOriginal.mailId, before.id));
    const result = await t.classify(before.id, "spam", 0);
    assert.equal(result.status, 200);
    const { message } = setMailSpam.response.parse(await result.json());
    assert.equal(message.folder, "spam");
    assert.equal(message.spamVerdict, "spam");
    assert.equal(message.spamSource, "manual");
    assert.equal(message.spamRevision, 1);
    assert.ok(message.spamClassifiedAt);
    const after = await t.read(before.id);
    // Entering Spam restarts its retention clock (ADR 0142); nothing else changes.
    assert.ok(after.folderChangedAt! >= before.folderChangedAt!);
    assert.deepEqual(after, {
      ...before,
      folder: "spam",
      spamVerdict: "spam",
      spamSource: "manual",
      spamRevision: 1,
      spamClassifiedAt: message.spamClassifiedAt,
      folderChangedAt: after.folderChangedAt,
    });
    assert.deepEqual(
      await t.db.select().from(mailAttachment).where(eq(mailAttachment.mailId, before.id)),
      files,
    );
    assert.deepEqual(
      await t.db.select().from(mailOriginal).where(eq(mailOriginal.mailId, before.id)),
      originals,
    );
    assert.deepEqual(await originalBytes(t.env, originals[0]!), received.bytes);
    const quarantined = await t.job(received.deliveryIds[0]!);
    assert.equal(quarantined.state, "cancelled");
    assert.equal(quarantined.reason, "spam_quarantine");
    assert.equal(quarantined.spamBlocked, true);
    const replay = await t.deliver(received.bytes);
    assert.equal(replay.mailId, before.id);
    assert.equal((await t.read(before.id)).spamRevision, 1);
    const page = mailPage.parse(
      await (await t.request("/api/mail?folder=spam", { cookie: t.owner.cookie })).json(),
    );
    assert.ok(page.messages.some((item) => item.id === before.id));
    for (const folder of ["inbox"])
      assert.equal(
        (
          await t.request(`/api/mail/${before.id}`, {
            cookie: t.owner.cookie,
            method: "PATCH",
            body: JSON.stringify({ folder }),
          })
        ).status,
        409,
      );
    assert.equal(
      (
        await t.request(`/api/mail/${before.id}`, {
          cookie: t.owner.cookie,
          method: "PATCH",
          body: JSON.stringify({ folder: "trash" }),
        })
      ).status,
      200,
    );
    const restored = await t.request(`/api/mail/${before.id}/restore`, {
      cookie: t.owner.cookie,
      method: "POST",
      body: JSON.stringify({}),
    });
    assert.equal(restored.status, 200);
    assert.equal((await t.read(before.id)).folder, "spam");
    assert.equal((await t.classify(before.id, "not_spam", 0)).status, 409);
    assert.equal((await t.classify(before.id, "not_spam", 1)).status, 200);
    assert.equal((await t.read(before.id)).folder, "inbox");
    assert.equal((await t.read(before.id)).spamRevision, 2);
    assert.equal((await t.job(quarantined.id)).spamBlocked, true);
    await processForwardDeliveries(t.env, {
      transport: t.transport,
      deliveryIds: received.deliveryIds,
    });
    assert.equal(t.sends, 0);
    assert.equal(
      (await t.db.select().from(forwardDelivery).where(eq(forwardDelivery.mailId, before.id)))
        .length,
      1,
    );
    assert.equal(t.outbox.filter((item) => item.template === "user-message").length, 0);
    assert.deepEqual(await originalBytes(t.env, originals[0]!), received.bytes);
  } finally {
    await t.dispose();
  }
});

test("spam writes require session/current ownership, input and incoming resolved state; generic folder PATCH cannot bypass the action", async () => {
  const t = await setup();
  try {
    const received = await t.deliver();
    assert.equal(
      (
        await t.request(`/api/mail/${received.mailId}/spam`, {
          method: "POST",
          body: JSON.stringify({ verdict: "spam", revision: 0 }),
        })
      ).status,
      401,
    );
    assert.equal((await t.classify(received.mailId, "spam", 0, t.other.cookie)).status, 404);
    assert.equal(
      (
        await t.request(`/api/mail/${received.mailId}/spam`, {
          cookie: t.owner.cookie,
          method: "POST",
          body: JSON.stringify({ verdict: "spam" }),
        })
      ).status,
      422,
    );
    assert.equal(
      (
        await t.request(`/api/mail/${received.mailId}`, {
          cookie: t.owner.cookie,
          method: "PATCH",
          body: JSON.stringify({ folder: "spam" }),
        })
      ).status,
      422,
    );
    for (const patch of [
      { folder: "sent", originFolder: "sent", deliveryState: "sent" },
      { folder: "drafts", originFolder: "drafts", deliveryState: "idle" },
      { folder: "inbox", originFolder: "inbox", deliveryState: "unknown" },
    ] as const) {
      await t.db.update(mail).set(patch).where(eq(mail.id, received.mailId));
      assert.equal((await t.classify(received.mailId, "spam", 0)).status, 409);
      assert.equal((await t.read(received.mailId)).spamRevision, 0);
    }
  } finally {
    await t.dispose();
  }
});

test("classification and forwarding cancellation are fenced against membership revocation at the final batch", async () => {
  const t = await setup();
  try {
    const received = await t.deliver(),
      binding = t.env.DB;
    let revoked = false;
    t.env.DB = new Proxy(binding, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            if (!revoked) {
              revoked = true;
              await t.db.delete(member).where(eq(member.id, t.membership.id));
            }
            return binding.batch(statements);
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(
      setSpamVerdict(t.env, t.box.organizationId, t.membership.userId, received.mailId, {
        verdict: "spam",
        revision: 0,
      }),
      (error: unknown) => error instanceof HTTPException && error.status === 409,
    );
    assert.equal((await t.read(received.mailId)).folder, "inbox");
    assert.equal((await t.job(received.deliveryIds[0]!)).state, "pending");
    assert.equal((await t.job(received.deliveryIds[0]!)).spamBlocked, false);
    assert.equal((await t.classify(received.mailId, "spam", 0)).status, 403);
  } finally {
    await t.dispose();
  }
});

test("Spam wins during forward preparation and blocks the final provider claim", async () => {
  const t = await setup();
  try {
    const received = await t.deliver();
    await processForwardDeliveries(t.env, {
      deliveryIds: received.deliveryIds,
      transport: {
        ...t.transport,
        prepare: async () => {
          assert.equal((await t.classify(received.mailId, "spam", 0)).status, 200);
        },
      },
    });
    const job = await t.job(received.deliveryIds[0]!);
    assert.equal(t.sends, 0);
    assert.equal(job.state, "cancelled");
    assert.equal(job.phase, "idle");
    assert.equal(job.reason, "spam_quarantine");
    assert.equal(job.attemptToken, null);
    assert.equal(job.attempts, 0);
  } finally {
    await t.dispose();
  }
});

test("concurrent opposite verdicts use one revision and a lost batch receipt remains reconcilable without replay", async () => {
  const t = await setup();
  try {
    const received = await t.deliver();
    const responses = await Promise.all([
      t.classify(received.mailId, "spam", 0),
      t.classify(received.mailId, "not_spam", 0),
    ]);
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
    const current = await t.read(received.mailId);
    assert.equal(current.spamRevision, 1);
    const binding = t.env.DB;
    let lost = false;
    t.env.DB = new Proxy(binding, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            const result = await binding.batch(statements);
            if (!lost) {
              lost = true;
              throw new Error("Classification commit receipt was lost.");
            }
            return result;
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    assert.equal((await t.classify(received.mailId, "spam", 1)).status, 500);
    const read = await t.request(`/api/mail/${received.mailId}`, { cookie: t.owner.cookie });
    assert.equal(read.status, 200);
    const reconciled = setMailSpam.response.parse(await read.json()).message;
    assert.equal(reconciled.spamVerdict, "spam");
    assert.equal(reconciled.spamRevision, 2);
    assert.equal((await t.job(received.deliveryIds[0]!)).spamBlocked, true);
    assert.equal((await t.classify(received.mailId, "spam", 1)).status, 409);
    assert.equal((await t.read(received.mailId)).spamRevision, 2);
  } finally {
    await t.dispose();
  }
});

test("Spam→Not spam cannot revive an in-flight definitive refusal, while accepted/unknown receipts remain truthful", async () => {
  for (const outcome of ["accepted", "refused", "unknown"] as const) {
    const t = await setup();
    try {
      const received = await t.deliver();
      let calls = 0;
      await processForwardDeliveries(t.env, {
        deliveryIds: received.deliveryIds,
        transport: {
          ...t.transport,
          send: async () => {
            calls++;
            assert.equal((await t.classify(received.mailId, "spam", 0)).status, 200);
            const inFlight = await t.job(received.deliveryIds[0]!);
            assert.equal(inFlight.state, "processing");
            assert.equal(inFlight.phase, "sending");
            assert.equal(inFlight.spamBlocked, true);
            assert.equal((await t.classify(received.mailId, "not_spam", 1)).status, 200);
            if (outcome === "refused") throw new ForwardRefusal("provider_rate_limit", true);
            if (outcome === "unknown") throw new Error("Provider outcome is unknown.");
            return { messageId: "accepted-after-classification" };
          },
        },
      });
      const job = await t.job(received.deliveryIds[0]!);
      assert.equal(job.spamBlocked, true);
      assert.equal(
        job.state,
        outcome === "accepted" ? "sent" : outcome === "unknown" ? "unknown" : "retry",
      );
      assert.equal(
        job.providerMessageId,
        outcome === "accepted" ? "accepted-after-classification" : null,
      );
      if (outcome === "unknown") {
        const reviewed = await resolveUnknownForwardDelivery(t.env, t.box.organizationId, job.id, {
          revision: job.revision,
          outcome: "not_sent",
        });
        assert.equal(reviewed.state, "failed");
        assert.equal(canRetryForwardDelivery(reviewed), false);
        await assert.rejects(
          retryForwardDelivery(t.env, t.box.organizationId, job.id, reviewed.revision),
        );
      }
      await processForwardDeliveries(t.env, {
        transport: t.transport,
        deliveryIds: received.deliveryIds,
        now: Date.now() + 2 * 86400000,
      });
      assert.equal(calls + t.sends, 1);
      assert.equal((await t.read(received.mailId)).folder, "inbox");
    } finally {
      await t.dispose();
    }
  }
});

test("enqueue reads quarantine from the published owned row; imported copies cannot enter automatic forwarding", async () => {
  const t = await setup();
  try {
    for (const source of ["inbound", "import"] as const) {
      const id = crypto.randomUUID();
      await t.db.insert(mail).values({
        id,
        organizationId: t.box.organizationId,
        mailboxId: t.box.id,
        from: "client@remote.example.test",
        to: t.box.address,
        subject: "Retained quarantine",
        text: "Retained body",
        source,
        folder: "spam",
        spamVerdict: "spam",
        spamSource: source === "inbound" ? "trusted_provider" : "archive_import",
        receivedAt: new Date().toISOString(),
      });
      const matches = await matchingForwardDestinations(t.db, t.box.organizationId, t.box.id, {
        from: "client@remote.example.test",
        to: t.box.address,
        subject: "Retained quarantine",
        text: "Retained body",
      });
      const statements = forwardEnqueueStatements(
        t.env,
        {
          id,
          organizationId: t.box.organizationId,
          mailboxId: t.box.id,
          envelopeFrom: t.box.address,
        },
        matches,
        null,
        Date.now(),
      );
      await t.env.DB.batch(statements.map((entry) => entry.statement));
      const jobs = await t.db
        .select()
        .from(forwardDelivery)
        .where(
          and(
            eq(forwardDelivery.mailId, id),
            eq(forwardDelivery.organizationId, t.box.organizationId),
          ),
        );
      if (source === "import") assert.equal(jobs.length, 0);
      else {
        assert.equal(jobs.length, 1);
        assert.equal(jobs[0]!.state, "suppressed");
        assert.equal(jobs[0]!.reason, "spam_quarantine");
        assert.equal(jobs[0]!.spamBlocked, true);
      }
    }
    await processForwardDeliveries(t.env, { transport: t.transport });
    assert.equal(t.sends, 0);
  } finally {
    await t.dispose();
  }
});

test("Spam cancels a held unverified-sender copy, which can then never be released", async () => {
  const t = await setup();
  try {
    const received = await t.deliver(t.raw(), false),
      id = received.deliveryIds[0]!;
    assert.equal((await t.job(id)).state, "held");
    assert.equal((await t.job(id)).reason, "sender_unverified");
    assert.equal((await t.classify(received.mailId, "spam", 0)).status, 200);
    const blocked = await t.job(id);
    assert.equal(blocked.state, "cancelled");
    assert.equal(blocked.reason, "spam_quarantine");
    assert.equal(blocked.spamBlocked, true);
    await assert.rejects(
      reviewHeldForwardDelivery(t.env, t.box.organizationId, id, {
        revision: blocked.revision,
        decision: "release",
      }),
      (error: unknown) => error instanceof HTTPException && error.status === 409,
    );
    await processForwardDeliveries(t.env, { transport: t.transport });
    assert.equal(t.sends, 0);
  } finally {
    await t.dispose();
  }
});
