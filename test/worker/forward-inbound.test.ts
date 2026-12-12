import assert from "node:assert/strict";
import { registerStorageFailureDiagnostics } from "../support/storage-diagnostics.ts";
import { test } from "node:test";
import { eq, ne } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  domain,
  domainClaim,
  forwardDelivery,
  forwardDestination,
  forwardRule,
  mail,
  mailbox,
  mailOriginal,
  mailDomainRouting,
  organization,
} from "../../src/worker/db/schema/index.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import { originalBytes, contentDigest } from "../../src/worker/mail-transfer.ts";
import {
  forwardConditionsSchema,
  reviewForwardDelivery,
} from "../../src/core/contracts/mail-forwarding.ts";
import { processForwardDeliveries } from "../../src/worker/forward-delivery.ts";
import {
  forwardLoopMarker,
  forwardWireBytes,
  type ForwardWireMessage,
} from "../../src/worker/forward-transport.ts";
import { sweepInboundOriginals } from "../../src/worker/inbound-originals.ts";
import { sweepAttachments } from "../../src/worker/attachments.ts";
import { operatorStatements } from "../../src/worker/operator-restrictions.ts";
import { assertRetiredThenPurged } from "../support/object-purge.ts";

registerStorageFailureDiagnostics();

const encoder = new TextEncoder();
async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("inbound-forward-owner@example.test"),
      other = await t.signUp("inbound-forward-other@example.test");
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { id: string }[] };
    const db = createDb(t.env.DB),
      [first] = await db.select().from(mailbox).where(eq(mailbox.id, mailboxes[0]!.id));
    assert.ok(first);
    const box = first,
      destinationId = crypto.randomUUID(),
      now = Date.now();
    await db.insert(forwardDestination).values({
      id: destinationId,
      organizationId: box.organizationId,
      address: "archive@external.example.test",
      state: "verified",
      revision: 1,
      expiresAt: now,
      sentAt: now,
      verifiedAt: now,
      createdAt: now,
    });
    for (const name of ["Business mail", "Also business mail"])
      await db.insert(forwardRule).values({
        id: crypto.randomUUID(),
        organizationId: box.organizationId,
        mailboxId: box.id,
        destinationId,
        name,
        enabled: true,
        conditions: forwardConditionsSchema.parse({
          subjectContains: "invoice",
          bodyContains: "trigger-at-end",
        }),
        createdAt: now,
      });
    function raw(
      id: string,
      options: {
        to?: string;
        loop?: string;
        long?: boolean;
        automatic?: boolean;
        body?: string;
      } = {},
    ) {
      return encoder.encode(
        [
          "From: Sender <sender@remote.example.test>",
          `To: ${options.to ?? box.address}`,
          "Subject: Invoice receipt",
          `Message-ID: <${id}@remote.example.test>`,
          "Date: Mon, 1 Jan 2024 09:30:00 +0000",
          ...(options.loop ? [`X-Senlo-Forwarded: ${options.loop}`] : []),
          ...(options.automatic ? ["Auto-Submitted: auto-generated"] : []),
          "MIME-Version: 1.0",
          'Content-Type: multipart/mixed; boundary="inbound-forward"',
          "",
          "--inbound-forward",
          "Content-Type: text/plain; charset=utf-8",
          "",
          `${options.long ? "x".repeat(110000) : (options.body ?? "Original body ")} trigger-at-end`,
          "--inbound-forward",
          "Content-Type: application/octet-stream",
          'Content-Disposition: attachment; filename="proof.bin"',
          "Content-Transfer-Encoding: base64",
          "",
          "AAH//go=",
          "--inbound-forward--",
          "",
        ].join("\r\n"),
      );
    }
    async function deliver(
      bytes: Uint8Array,
      recipient = box.address,
      envelopeFrom = "sender@remote.example.test",
    ) {
      let rejected: string | null = null;
      const receipt = await receiveInbound(
        {
          from: envelopeFrom,
          to: recipient,
          rawSize: bytes.length,
          raw: new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          headers: new Headers(),
          setReject(reason) {
            rejected = reason;
          },
          forward: async () => ({ messageId: "not-used" }),
          reply: async () => ({ messageId: "not-used" }),
        },
        t.env,
        { waitUntil() {} },
        { dispatchForwarding: false },
      );
      return { receipt, rejected };
    }
    function beforePublish(action: () => Promise<unknown>) {
      const binding = t.env.DB;
      let intercepted = false;
      t.env.DB = new Proxy(binding, {
        get(target, key) {
          if (key === "batch")
            return async (statements: D1PreparedStatement[]) => {
              if (!intercepted) {
                intercepted = true;
                await action();
              }
              return binding.batch(statements);
            };
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }
    return { ...t, owner, other, db, box, destinationId, raw, deliver, beforePublish };
  });
}

test("live incoming publication retains exact original/files and atomically deduplicates destinations, including full-body matches beyond the reading view", async () => {
  const t = await setup();
  try {
    const raw = t.raw("live-original", { long: true, automatic: true }),
      first = await t.deliver(raw);
    assert.equal(first.rejected, null);
    assert.ok(first.receipt);
    assert.equal(first.receipt.deliveryIds.length, 1);
    const [message] = await t.db.select().from(mail).where(eq(mail.id, first.receipt.mailId));
    assert.equal(message!.hasOriginal, true);
    assert.equal(message!.contentTruncated, true);
    assert.equal(message!.source, "inbound");
    assert.equal(message!.text.includes("trigger-at-end"), false);
    const [original] = await t.db
      .select()
      .from(mailOriginal)
      .where(eq(mailOriginal.mailId, first.receipt.mailId));
    assert.deepEqual(await originalBytes(t.env, original!), raw);
    const [job] = await t.db
      .select()
      .from(forwardDelivery)
      .where(eq(forwardDelivery.id, first.receipt.deliveryIds[0]!));
    assert.equal(job!.matchingRules.length, 2);
    assert.equal(job!.state, "held");
    assert.equal(job!.reason, "sender_unverified");
    const released = await t.request(`/api/mail-forwarding/deliveries/${job!.id}/review`, {
      cookie: t.owner.cookie,
      method: "POST",
      body: JSON.stringify({ revision: job!.revision, decision: "release" }),
    });
    assert.equal(released.status, 200, await released.clone().text());
    assert.equal(
      reviewForwardDelivery.response.parse(await released.json()).delivery.state,
      "pending",
    );
    const replay = await t.deliver(raw);
    assert.equal(replay.receipt!.mailId, first.receipt.mailId);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 1);
    const sent: ForwardWireMessage[] = [];
    await processForwardDeliveries(t.env, {
      transport: {
        provider: "test",
        prepare: async () => {},
        send: async (message) => {
          sent.push(message);
          return { messageId: "provider-accepted" };
        },
      },
    });
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.raw, await forwardWireBytes(t.env, raw, job!));
    assert.equal(sent[0]!.from, t.box.address);
    assert.equal(sent[0]!.to, "archive@external.example.test");
    const download = await t.request(`/api/mail-forwarding/deliveries/${job!.id}/content`, {
      cookie: t.owner.cookie,
    });
    assert.equal(download.status, 200);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), sent[0]!.raw);
    assert.equal(
      (
        await t.request(`/api/mail-forwarding/deliveries/${job!.id}/content`, {
          cookie: t.other.cookie,
        })
      ).status,
      404,
    );
    assert.equal(
      (await t.db.select().from(mail).where(eq(mail.id, first.receipt.mailId))).length,
      1,
    );
    assert.equal(t.outbox.filter((item) => item.template === "user-message").length, 0);
  } finally {
    await t.dispose();
  }
});

test("Sent, draft and sample Message-ID collisions cannot swallow incoming mail or its forwarding journal", async () => {
  for (const kind of ["sent", "drafts", "sample"] as const) {
    const t = await setup();
    try {
      const id = crypto.randomUUID(),
        key = `${kind}-collision`,
        raw = t.raw(key),
        folder = kind === "sample" ? "inbox" : kind;
      await t.db.insert(mail).values({
        id,
        organizationId: t.box.organizationId,
        mailboxId: t.box.id,
        from: t.box.address,
        to: t.box.address,
        subject: "Local copy must stay intact",
        text: "Existing local content",
        folder,
        originFolder: folder,
        isDemo: kind === "sample",
        source: "native",
        messageId: `<${key}@remote.example.test>`,
        receivedAt: new Date().toISOString(),
        deliveryState: kind === "sent" ? "sent" : "idle",
      });
      const received = await t.deliver(raw);
      assert.equal(received.rejected, null);
      assert.ok(received.receipt);
      assert.notEqual(received.receipt.mailId, id);
      assert.equal(received.receipt.deliveryIds.length, 1);
      const [incoming] = await t.db.select().from(mail).where(eq(mail.id, received.receipt.mailId));
      assert.equal(incoming!.source, "inbound");
      assert.equal(incoming!.folder, "inbox");
      assert.equal(incoming!.hasOriginal, true);
      const [original] = await t.db
        .select()
        .from(mailOriginal)
        .where(eq(mailOriginal.mailId, incoming!.id));
      assert.deepEqual(await originalBytes(t.env, original!), raw);
      const [local] = await t.db.select().from(mail).where(eq(mail.id, id));
      assert.equal(local!.folder, folder);
      assert.equal(local!.text, "Existing local content");
      assert.equal(local!.subject, "Local copy must stay intact");
      const replay = await t.deliver(raw);
      assert.equal(replay.receipt!.mailId, incoming!.id);
      assert.deepEqual(replay.receipt!.deliveryIds, received.receipt.deliveryIds);
      assert.equal((await t.db.select().from(mail)).length, 2);
      assert.equal((await t.db.select().from(mailOriginal)).length, 1);
      assert.equal((await t.db.select().from(forwardDelivery)).length, 1);
    } finally {
      await t.dispose();
    }
  }
});

test("different mail reusing a Message-ID is retained and forwarded; only the exact envelope and bytes replay", async () => {
  const t = await setup();
  try {
    const first = t.raw("reused-id"),
      changed = t.raw("reused-id", { body: "Spoofed replacement " });
    const original = await t.deliver(first);
    const collision = await t.deliver(changed);
    const otherSender = await t.deliver(first, t.box.address, "relay@other.example.test");
    const replay = await t.deliver(first);
    for (const result of [original, collision, otherSender, replay])
      assert.equal(result.rejected, null);
    const ids = new Set([original, collision, otherSender].map((result) => result.receipt!.mailId));
    assert.equal(ids.size, 3);
    assert.equal(replay.receipt!.mailId, original.receipt!.mailId);
    assert.deepEqual(replay.receipt!.deliveryIds, original.receipt!.deliveryIds);
    const rows = await t.db.select().from(mail).where(eq(mail.mailboxId, t.box.id));
    assert.equal(rows.length, 3);
    assert.ok(rows.every((row) => row.messageId === "<reused-id@remote.example.test>"));
    assert.equal(
      rows.find((row) => row.id === collision.receipt!.mailId)!.text.includes("Spoofed"),
      true,
    );
    assert.equal((await t.db.select().from(mailOriginal)).length, 3);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 3);
    for (const result of [original, collision, otherSender]) {
      const [stored] = await t.db
        .select()
        .from(mailOriginal)
        .where(eq(mailOriginal.mailId, result.receipt!.mailId));
      const [row] = rows.filter((candidate) => candidate.id === result.receipt!.mailId);
      assert.equal(row!.receiptSha256, stored!.sha256);
    }
  } finally {
    await t.dispose();
  }
});

test("concurrent exact deliveries publish one receipt while concurrent same-ID different mail both survive", async () => {
  const t = await setup();
  try {
    const raw = t.raw("concurrent-exact");
    const exact = await Promise.all([t.deliver(raw), t.deliver(raw)]);
    assert.equal(exact[0]!.receipt!.mailId, exact[1]!.receipt!.mailId);
    const distinct = await Promise.all([
      t.deliver(t.raw("concurrent-distinct", { body: "First " })),
      t.deliver(t.raw("concurrent-distinct", { body: "Second " })),
    ]);
    assert.notEqual(distinct[0]!.receipt!.mailId, distinct[1]!.receipt!.mailId);
    assert.equal((await t.db.select().from(mail)).length, 3);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 3);
  } finally {
    await t.dispose();
  }
});

test("held unverified-sender copies are never sent until an administrator releases them; discard and changed policy cancel", async () => {
  const t = await setup();
  try {
    const sent: ForwardWireMessage[] = [];
    const transport = {
      provider: "test",
      prepare: async () => {},
      send: async (message: ForwardWireMessage) => {
        sent.push(message);
        return { messageId: "provider-accepted" };
      },
    };
    const review = (id: string, revision: number, decision: string, cookie = t.owner.cookie) =>
      t.request(`/api/mail-forwarding/deliveries/${id}/review`, {
        cookie,
        method: "POST",
        body: JSON.stringify({ revision, decision }),
      });
    const job = async (id: string) =>
      (await t.db.select().from(forwardDelivery).where(eq(forwardDelivery.id, id)))[0]!;
    const [kept, dropped, stale] = await Promise.all(
      ["held-release", "held-discard", "held-policy"].map(async (key) => {
        const result = await t.deliver(t.raw(key));
        assert.equal(result.receipt!.deliveryIds.length, 1);
        return result.receipt!.deliveryIds[0]!;
      }),
    );
    await processForwardDeliveries(t.env, { transport });
    assert.equal(sent.length, 0);
    for (const id of [kept!, dropped!, stale!]) assert.equal((await job(id)).state, "held");

    assert.equal((await review(kept!, 0, "release", t.other.cookie)).status, 404);
    assert.equal((await review(kept!, 3, "release")).status, 409);
    assert.equal((await review(kept!, 0, "send")).status, 422);
    assert.equal((await review(kept!, 0, "release")).status, 200);
    assert.equal((await job(kept!)).state, "pending");
    assert.equal((await job(kept!)).reason, "admin_released");
    assert.equal((await review(kept!, 1, "release")).status, 409);

    assert.equal((await review(dropped!, 0, "discard")).status, 200);
    assert.equal((await job(dropped!)).state, "cancelled");
    assert.equal((await job(dropped!)).reason, "admin_discarded");

    await t.db
      .update(forwardRule)
      .set({ enabled: false, revision: 9 })
      .where(eq(forwardRule.organizationId, t.box.organizationId));
    assert.equal((await review(stale!, 0, "release")).status, 200);
    assert.equal((await job(stale!)).state, "cancelled");
    assert.equal((await job(stale!)).reason, "authority_changed");

    await t.db
      .update(forwardRule)
      .set({ enabled: true, revision: 10 })
      .where(eq(forwardRule.organizationId, t.box.organizationId));
    // The released snapshot names the old rule revisions, so it is cancelled
    // at the final claim rather than sent under the newer policy.
    await processForwardDeliveries(t.env, { transport });
    assert.equal(sent.length, 0);
    assert.equal((await job(kept!)).state, "cancelled");
  } finally {
    await t.dispose();
  }
});

test("loop markers suppress forwarding while retaining mail; disabling rules stops future enqueues without retroactive history sends", async () => {
  const t = await setup();
  try {
    const marker = (organizationId: string) =>
      forwardLoopMarker(t.env, { id: crypto.randomUUID(), organizationId });
    const jobFor = async (receipt: { deliveryIds: string[] } | null) => {
      assert.equal(receipt?.deliveryIds.length, 1);
      const [job] = await t.db
        .select()
        .from(forwardDelivery)
        .where(eq(forwardDelivery.id, receipt.deliveryIds[0]!));
      return job!;
    };
    // A sender cannot switch off forwarding by writing the header itself, nor by
    // replaying a marker another workspace's forwarding produced.
    const forged = await jobFor(
      (await t.deliver(t.raw("forged", { loop: "earlier-delivery" }))).receipt,
    );
    assert.equal(forged.state, "held");
    assert.equal(forged.reason, "sender_unverified");
    const [foreign] = await t.db
      .select({ organizationId: mailbox.organizationId })
      .from(mailbox)
      .where(ne(mailbox.organizationId, t.box.organizationId));
    assert.ok(foreign);
    const foreignMarker = await marker(foreign.organizationId);
    const replayed = await jobFor(
      (await t.deliver(t.raw("foreign-loop", { loop: foreignMarker }))).receipt,
    );
    assert.equal(replayed.state, "held");
    const job = await jobFor(
      (await t.deliver(t.raw("loop", { loop: await marker(t.box.organizationId) }))).receipt,
    );
    assert.equal(job.state, "suppressed");
    assert.equal(job.reason, "loop_detected");
    await t.db
      .update(forwardRule)
      .set({ enabled: false, revision: 1 })
      .where(eq(forwardRule.organizationId, t.box.organizationId));
    const stopped = await t.deliver(t.raw("stopped"));
    assert.ok(stopped.receipt);
    assert.deepEqual(stopped.receipt.deliveryIds, []);
    await t.db
      .update(forwardRule)
      .set({ enabled: true, revision: 2 })
      .where(eq(forwardRule.organizationId, t.box.organizationId));
    assert.equal((await t.db.select().from(forwardDelivery)).length, 3);
    assert.equal(
      (await t.db.select().from(mail).where(eq(mail.organizationId, t.box.organizationId))).length,
      4,
    );
  } finally {
    await t.dispose();
  }
});

test("destination changes between matching and the final batch cannot publish an obsolete forwarding instruction", async () => {
  const t = await setup();
  try {
    t.beforePublish(() =>
      t.db
        .update(forwardDestination)
        .set({ state: "disabled", revision: 2 })
        .where(eq(forwardDestination.id, t.destinationId)),
    );
    const result = await t.deliver(t.raw("policy-race"));
    assert.ok(result.receipt);
    assert.equal(result.rejected, null);
    assert.deepEqual(result.receipt.deliveryIds, []);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 0);
    assert.equal(
      (await t.db.select().from(mail).where(eq(mail.id, result.receipt.mailId))).length,
      1,
    );
  } finally {
    await t.dispose();
  }
});

test("domain ownership revoked at publication cannot publish either retained mail or its forwarding journal", async () => {
  const t = await setup();
  try {
    const id = crypto.randomUUID(),
      name = "claim-race.example.test",
      to = `unknown@${name}`;
    await t.db.insert(domain).values({
      id,
      organizationId: t.box.organizationId,
      name,
      token: "proof",
      state: "active",
      createdAt: new Date().toISOString(),
    });
    await t.db.insert(domainClaim).values({ name, domainId: id });
    await t.db.insert(mailDomainRouting).values({
      domainId: id,
      organizationId: t.box.organizationId,
      catchAllMailboxId: t.box.id,
      revision: 1,
    });
    t.beforePublish(() => t.db.delete(domainClaim).where(eq(domainClaim.domainId, id)));
    const result = await t.deliver(t.raw("claim-race", { to }), to);
    assert.equal(result.receipt, null);
    assert.match(result.rejected!, /routing changed/);
    assert.equal(
      (await t.db.select().from(mail).where(eq(mail.organizationId, t.box.organizationId))).length,
      0,
    );
    assert.equal((await t.db.select().from(forwardDelivery)).length, 0);
    await sweepInboundOriginals(t.env, Date.now() + 25 * 60 * 60 * 1000);
    await sweepAttachments(t.env, Date.now() + 25 * 60 * 60 * 1000);
    await assertRetiredThenPurged(t.env);
  } finally {
    await t.dispose();
  }
});

test("a lost publication receipt replays the same retained message and forwarding instruction; private originals survive cleanup until their workspace is deleted", async () => {
  const t = await setup();
  try {
    const binding = t.env.DB;
    let lost = true;
    t.env.DB = new Proxy(binding, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            const result = await binding.batch(statements);
            if (lost) {
              lost = false;
              throw new Error("Lost publication receipt");
            }
            return result;
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const raw = t.raw("lost-publish");
    await assert.rejects(t.deliver(raw));
    const replay = await t.deliver(raw);
    assert.ok(replay.receipt);
    assert.equal(replay.receipt.deliveryIds.length, 1);
    const [original] = await t.db
      .select()
      .from(mailOriginal)
      .where(eq(mailOriginal.mailId, replay.receipt.mailId));
    assert.equal(
      await contentDigest(await originalBytes(t.env, original!)),
      await contentDigest(raw),
    );
    await sweepInboundOriginals(t.env, Date.now() + 25 * 60 * 60 * 1000);
    assert.deepEqual(await originalBytes(t.env, original!), raw);
    await t.db.delete(organization).where(eq(organization.id, t.box.organizationId));
    await sweepInboundOriginals(t.env, Date.now() + 25 * 60 * 60 * 1000);
    await sweepAttachments(t.env, Date.now() + 25 * 60 * 60 * 1000);
    await assertRetiredThenPurged(t.env);
  } finally {
    await t.dispose();
  }
});

test("a sending stop holds forwarded copies until sending resumes", async () => {
  const t = await setup();
  try {
    const operate = (command: "stop-sending" | "resume-sending") =>
      t.env.DB.batch(
        operatorStatements(command, {
          subjectId: t.box.organizationId,
          reason: "ticket 7: reported spam run",
          now: Date.now(),
          id: crypto.randomUUID(),
        }).map((s) => t.env.DB.prepare(s.sql).bind(...s.params)),
      );
    const first = await t.deliver(t.raw("stopped-forward"));
    const id = first.receipt!.deliveryIds[0]!;
    const [held] = await t.db.select().from(forwardDelivery).where(eq(forwardDelivery.id, id));
    const released = await t.request(`/api/mail-forwarding/deliveries/${id}/review`, {
      cookie: t.owner.cookie,
      method: "POST",
      body: JSON.stringify({ revision: held!.revision, decision: "release" }),
    });
    assert.equal(released.status, 200);
    await operate("stop-sending");
    const sent: ForwardWireMessage[] = [];
    const transport = {
      provider: "test" as const,
      prepare: async () => {},
      send: async (message: ForwardWireMessage) => {
        sent.push(message);
        return { messageId: "provider-accepted" };
      },
    };
    await processForwardDeliveries(t.env, { transport });
    assert.equal(sent.length, 0);
    const [waiting] = await t.db.select().from(forwardDelivery).where(eq(forwardDelivery.id, id));
    assert.equal(waiting!.state, "pending");
    assert.equal(waiting!.reason, "sending_stopped");
    assert.ok(waiting!.nextAttemptAt! > Date.now() + 30 * 60 * 1000);
    // Receiving continues while sending is stopped.
    const later = await t.deliver(t.raw("stopped-receive"));
    assert.equal(later.rejected, null);

    await operate("resume-sending");
    await processForwardDeliveries(t.env, { transport, now: Date.now() + 2 * 60 * 60 * 1000 });
    assert.equal(sent.length, 1);
    const [done] = await t.db.select().from(forwardDelivery).where(eq(forwardDelivery.id, id));
    assert.equal(done!.state, "sent");
  } finally {
    await t.dispose();
  }
});
