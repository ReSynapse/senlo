import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  mailbox,
  mail,
  mailOriginal,
  forwardDestination,
  forwardRule,
  forwardDelivery,
  domain,
  domainClaim,
  mailDomainRouting,
} from "../../src/worker/db/schema/index.ts";
import { contentDigest } from "../../src/worker/mail-transfer.ts";
import {
  processForwardDeliveries,
  retryForwardDelivery,
  resolveUnknownForwardDelivery,
  ownedForwardDelivery,
} from "../../src/worker/forward-delivery.ts";
import {
  ForwardRefusal,
  forwardLoopMarker,
  forwardWireBytes,
  type ForwardTransport,
  type ForwardWireMessage,
} from "../../src/worker/forward-transport.ts";
import { workspaceObject } from "../../src/worker/object-encryption.ts";

const encoder = new TextEncoder();
async function setup() {
  const t = await createTestApp();
  await t.signUp("forward-worker@example.test", "Forward Worker");
  const db = createDb(t.env.DB),
    [box] = await db.select().from(mailbox),
    now = Date.now();
  assert.ok(box);
  const destinationId = crypto.randomUUID(),
    ruleId = crypto.randomUUID();
  await db.insert(forwardDestination).values({
    id: destinationId,
    organizationId: box.organizationId,
    address: "destination@external.test",
    state: "verified",
    revision: 0,
    expiresAt: now + 86400000,
    sentAt: now,
    verifiedAt: now,
    createdAt: now,
  });
  await db.insert(forwardRule).values({
    id: ruleId,
    organizationId: box.organizationId,
    mailboxId: box.id,
    destinationId,
    name: "All incoming",
    enabled: true,
    conditions: { fromContains: "", toContains: "", subjectContains: "", bodyContains: "" },
    createdAt: now,
  });
  const sent: ForwardWireMessage[] = [];
  const transport: ForwardTransport = {
    provider: "test",
    prepare: async () => {},
    send: async (message) => {
      sent.push(message);
      return { messageId: "accepted-by-provider" };
    },
  };
  async function seed(
    options: {
      raw?: Uint8Array;
      state?: (typeof forwardDelivery.$inferSelect)["state"];
      phase?: (typeof forwardDelivery.$inferSelect)["phase"];
      attempts?: number;
      recipient?: string;
    } = {},
  ) {
    const mailId = crypto.randomUUID(),
      id = crypto.randomUUID(),
      originalId = crypto.randomUUID();
    const raw =
      options.raw ??
      encoder.encode(
        `From: Original <original@example.test>\r\nTo: ${box!.address}\r\nMessage-ID: <${mailId}@example.test>\r\nSubject: Forward this\r\n\r\nOriginal retained body.\r\n`,
      );
    await db.insert(mail).values({
      id: mailId,
      organizationId: box!.organizationId,
      mailboxId: box!.id,
      from: "original@example.test",
      to: options.recipient ?? box!.address,
      subject: "Forward this",
      text: "Original retained body.",
      receivedAt: new Date(now).toISOString(),
      hasOriginal: true,
      source: "inbound",
    });
    await db.insert(mailOriginal).values({
      id: originalId,
      organizationId: box!.organizationId,
      mailboxId: box!.id,
      mailId,
      candidateMailId: mailId,
      source: "inbound",
      sourceKey: await contentDigest(raw),
      copyKey: mailId,
      sha256: await contentDigest(raw),
      size: raw.length,
      objectKey: `originals/${originalId}`,
      metadata: "{}",
      labels: [],
      state: "ready",
      createdAt: now,
    });
    await t.env.MAIL_FILES!.put(`originals/${originalId}`, raw, {
      customMetadata: workspaceObject(box!.organizationId),
    });
    await db.insert(forwardDelivery).values({
      id,
      organizationId: box!.organizationId,
      mailId,
      mailboxId: box!.id,
      destinationId,
      destinationRevision: 0,
      addressSnapshot: "destination@external.test",
      envelopeFrom: box!.address,
      matchingRules: [{ id: ruleId, revision: 0 }],
      state: options.state ?? "pending",
      phase: options.phase ?? "idle",
      attempts: options.attempts ?? 0,
      nextAttemptAt: now - 1000,
      leaseUntil: now - 100,
      attemptToken: options.state === "processing" ? "expired-attempt" : null,
      createdAt: now,
      updatedAt: now,
    });
    return { id, mailId, originalId, raw, objectKey: `originals/${originalId}` };
  }
  const read = (id: string) => ownedForwardDelivery(db, box.organizationId, id);
  return { ...t, db, box, now, destinationId, ruleId, sent, transport, seed, read };
}
test("durable forwarding claims once across concurrent drains, preserves raw MIME and retained original, and bounds due selection", async () => {
  const t = await setup();
  try {
    const entry = await t.seed();
    await Promise.all(
      Array.from({ length: 5 }, () =>
        processForwardDeliveries(t.env, { transport: t.transport, now: t.now }),
      ),
    );
    assert.equal(t.sent.length, 1);
    assert.deepEqual(
      t.sent[0]!.raw,
      await forwardWireBytes(t.env, entry.raw, {
        id: entry.id,
        organizationId: t.box.organizationId,
      }),
    );
    const receipt = await t.read(entry.id);
    assert.equal(receipt.state, "sent");
    assert.equal(receipt.phase, "idle");
    assert.equal(receipt.attempts, 1);
    assert.equal(receipt.providerMessageId, "accepted-by-provider");
    assert.deepEqual(
      new Uint8Array(await (await t.env.MAIL_FILES!.get(entry.objectKey))!.arrayBuffer()),
      entry.raw,
    );
    assert.equal((await t.db.select().from(mail)).length, 1);
    for (let index = 0; index < 7; index++) await t.seed();
    const batch = await processForwardDeliveries(t.env, {
      transport: t.transport,
      now: t.now,
      limit: 99,
    });
    assert.equal(batch.processed, 5);
    assert.equal(t.sent.length, 6);
    assert.equal(
      (await t.db.select().from(forwardDelivery)).filter((row) => row.state === "pending").length,
      2,
    );
  } finally {
    await t.dispose();
  }
});
test("definitive rate refusals back off without blind resends and stop after five provider attempts", async () => {
  const t = await setup();
  try {
    const entry = await t.seed();
    let attempts = 0;
    const rate: ForwardTransport = {
      ...t.transport,
      send: async () => {
        attempts++;
        throw new ForwardRefusal("provider_rate_limit", true);
      },
    };
    let now = t.now;
    for (let attempt = 1; attempt <= 5; attempt++) {
      await processForwardDeliveries(t.env, { transport: rate, now });
      const row = await t.read(entry.id);
      assert.equal(row.attempts, attempt);
      assert.equal(row.state, attempt < 5 ? "retry" : "failed");
      assert.ok(row.nextAttemptAt > now);
      assert.equal(row.reason, "provider_rate_limit");
      await processForwardDeliveries(t.env, { transport: rate, now });
      assert.equal(attempts, attempt);
      now = row.nextAttemptAt;
    }
    const row = await t.read(entry.id);
    await assert.rejects(
      retryForwardDelivery(t.env, t.box.organizationId, row.id, row.revision),
      (error) => error instanceof HTTPException && error.status === 409,
    );
    assert.equal(attempts, 5);
  } finally {
    await t.dispose();
  }
});
test("targeted fixture processing cannot recover or send other deliveries, even in the same workspace", async () => {
  const t = await setup();
  try {
    const target = await t.seed(),
      unrelated = await t.seed({ state: "processing", phase: "sending", attempts: 1 });
    assert.equal(
      (
        await processForwardDeliveries(t.env, {
          transport: t.transport,
          now: t.now,
          deliveryIds: [target.id, target.id],
          organizationId: t.box.organizationId,
          limit: 5,
        })
      ).processed,
      1,
    );
    assert.equal((await t.read(target.id)).state, "sent");
    assert.equal((await t.read(unrelated.id)).state, "processing");
    assert.equal(
      (
        await processForwardDeliveries(t.env, {
          transport: t.transport,
          now: t.now,
          deliveryIds: [unrelated.id],
          organizationId: "foreign-workspace",
        })
      ).processed,
      0,
    );
    assert.equal(
      (
        await processForwardDeliveries(t.env, {
          transport: t.transport,
          now: t.now,
          deliveryIds: [],
        })
      ).processed,
      0,
    );
    assert.equal((await t.read(unrelated.id)).state, "processing");
    assert.equal(t.sent.length, 1);
    await assert.rejects(
      processForwardDeliveries(t.env, {
        deliveryIds: Array.from({ length: 21 }, () => crypto.randomUUID()),
      }),
      /at most 20/,
    );
  } finally {
    await t.dispose();
  }
});
test("a lease that expires during preparation safely retries without a provider attempt", async () => {
  const t = await setup();
  try {
    const entry = await t.seed();
    const options = {
      now: t.now,
      transport: {
        ...t.transport,
        prepare: async () => {
          options.now += 5 * 60 * 1000 + 1;
        },
      },
    };
    await processForwardDeliveries(t.env, options);
    const row = await t.read(entry.id);
    assert.equal(row.state, "retry");
    assert.equal(row.reason, "lease_expired_preparing");
    assert.equal(row.attempts, 0);
    assert.equal(t.sent.length, 0);
    await processForwardDeliveries(t.env, { transport: t.transport, now: options.now + 1 });
    assert.equal((await t.read(entry.id)).state, "sent");
    assert.equal(t.sent.length, 1);
  } finally {
    await t.dispose();
  }
});
test("missing or damaged source storage retries before sending; oversized wire and forwarding loops are explicit retained outcomes", async () => {
  const t = await setup();
  try {
    const entry = await t.seed();
    await t.env.MAIL_FILES!.delete(entry.objectKey);
    await processForwardDeliveries(t.env, { transport: t.transport, now: t.now });
    let row = await t.read(entry.id);
    assert.equal(row.state, "retry");
    assert.equal(row.reason, "storage_unavailable");
    assert.equal(row.attempts, 0);
    assert.equal(t.sent.length, 0);
    await t.env.MAIL_FILES!.put(entry.objectKey, entry.raw, {
      customMetadata: workspaceObject(t.box!.organizationId),
    });
    await processForwardDeliveries(t.env, { transport: t.transport, now: row.nextAttemptAt });
    row = await t.read(entry.id);
    assert.equal(row.state, "sent");
    assert.equal(row.attempts, 1);
    // A sender-written marker is content; only this workspace's signed one is a loop.
    const forged = await t.seed({
      raw: encoder.encode(
        "X-Senlo-Forwarded: another-delivery\r\nFrom: original@example.test\r\n\r\nForged.",
      ),
    });
    await processForwardDeliveries(t.env, { transport: t.transport, now: t.now });
    assert.equal((await t.read(forged.id)).state, "sent");
    const marker = await forwardLoopMarker(t.env, {
      id: crypto.randomUUID(),
      organizationId: t.box.organizationId,
    });
    const loop = await t.seed({
      raw: encoder.encode(
        `X-Senlo-Forwarded: ${marker}\r\nFrom: original@example.test\r\n\r\nRetained.`,
      ),
    });
    await processForwardDeliveries(t.env, { transport: t.transport, now: t.now });
    assert.equal((await t.read(loop.id)).state, "suppressed");
    assert.equal((await t.read(loop.id)).reason, "loop_detected");
    const largeButValid = new Uint8Array(6 * 1024 * 1024).fill(65);
    largeButValid.set(encoder.encode("From: source@example.test\r\n\r\n"));
    const accepted = await t.seed({ raw: largeButValid });
    await processForwardDeliveries(t.env, { transport: t.transport, now: t.now });
    assert.equal((await t.read(accepted.id)).state, "sent");
    const big = new Uint8Array(25 * 1024 * 1024).fill(65);
    big.set(encoder.encode("From: source@example.test\r\n\r\n"));
    const oversized = await t.seed({ raw: big });
    await processForwardDeliveries(t.env, { transport: t.transport, now: t.now });
    const large = await t.read(oversized.id);
    assert.equal(large.state, "failed");
    assert.equal(large.reason, "content_too_large");
    assert.equal(large.attempts, 0);
    assert.equal(t.sent.length, 3);
  } finally {
    await t.dispose();
  }
});
test("expired preparation safely retries, expired sending and ambiguous or timed-out receipts require explicit review", async () => {
  const t = await setup();
  try {
    const preparing = await t.seed({ state: "processing", phase: "preparing" });
    await processForwardDeliveries(t.env, { transport: t.transport, now: t.now });
    assert.equal((await t.read(preparing.id)).state, "sent");
    const sending = await t.seed({ state: "processing", phase: "sending", attempts: 1 });
    await processForwardDeliveries(t.env, { transport: t.transport, now: t.now });
    assert.equal((await t.read(sending.id)).state, "unknown");
    assert.equal(t.sent.length, 1);
    const ambiguous = await t.seed();
    const unknown: ForwardTransport = {
      ...t.transport,
      send: async () => {
        throw new Error("private ambiguous provider response");
      },
    };
    await processForwardDeliveries(t.env, { transport: unknown, now: t.now });
    assert.equal((await t.read(ambiguous.id)).state, "unknown");
    const timed = await t.seed();
    let late!: (value: { messageId: string }) => void;
    const delayed: ForwardTransport = {
      ...t.transport,
      send: () =>
        new Promise((resolve) => {
          late = resolve;
        }),
    };
    await processForwardDeliveries(t.env, { transport: delayed, now: t.now, sendTimeoutMs: 1 });
    assert.equal((await t.read(timed.id)).state, "unknown");
    late({ messageId: "late-acceptance" });
    await processForwardDeliveries(t.env, { transport: t.transport, now: t.now + 86400000 });
    assert.equal(t.sent.length, 1);
    assert.equal((await t.read(timed.id)).state, "unknown");
  } finally {
    await t.dispose();
  }
});
test("authority edits during preparation atomically cancel before provider; changed domain/catch-all/exact precedence also blocks sends", async () => {
  const t = await setup();
  try {
    const entry = await t.seed();
    const edited: ForwardTransport = {
      ...t.transport,
      prepare: async () => {
        await t.db.update(forwardRule).set({ revision: 1 }).where(eq(forwardRule.id, t.ruleId));
      },
    };
    await processForwardDeliveries(t.env, { transport: edited, now: t.now });
    assert.equal((await t.read(entry.id)).state, "cancelled");
    assert.equal(t.sent.length, 0);
    await t.db.update(forwardRule).set({ revision: 0 }).where(eq(forwardRule.id, t.ruleId));
    const domainId = crypto.randomUUID(),
      hostname = "routing.example.test";
    await t.db.insert(domain).values({
      id: domainId,
      organizationId: t.box.organizationId,
      name: hostname,
      token: "test",
      state: "active",
      createdAt: new Date().toISOString(),
    });
    await t.db.insert(domainClaim).values({ name: hostname, domainId });
    await t.db
      .insert(mailDomainRouting)
      .values({ domainId, organizationId: t.box.organizationId, catchAllMailboxId: t.box.id });
    const routed = await t.seed({ recipient: `unknown@${hostname}` });
    const revoke: ForwardTransport = {
      ...t.transport,
      prepare: async () => {
        await t.db.delete(domainClaim).where(eq(domainClaim.domainId, domainId));
      },
    };
    await processForwardDeliveries(t.env, { transport: revoke, now: t.now });
    assert.equal((await t.read(routed.id)).state, "cancelled");
    assert.equal(t.sent.length, 0);
    await t.db.insert(domainClaim).values({ name: hostname, domainId });
    const precedence = await t.seed({ recipient: `specific@${hostname}` });
    const exact: ForwardTransport = {
      ...t.transport,
      prepare: async () => {
        await t.db.insert(mailbox).values({
          id: crypto.randomUUID(),
          organizationId: t.box.organizationId,
          address: `specific@${hostname}`,
          name: "New exact mailbox",
        });
      },
    };
    await processForwardDeliveries(t.env, { transport: exact, now: t.now });
    assert.equal((await t.read(precedence.id)).state, "cancelled");
    assert.equal(t.sent.length, 0);
  } finally {
    await t.dispose();
  }
});
test("owned revision checks gate safe retries and explicit unknown outcomes, without resetting attempt counts", async () => {
  const t = await setup();
  try {
    const entry = await t.seed();
    const refusal: ForwardTransport = {
      ...t.transport,
      send: async () => {
        throw new ForwardRefusal("provider_sender_unverified");
      },
    };
    await processForwardDeliveries(t.env, { transport: refusal, now: t.now });
    let row = await t.read(entry.id);
    assert.equal(row.state, "failed");
    await assert.rejects(
      retryForwardDelivery(t.env, "foreign-org", entry.id, row.revision),
      (error) => error instanceof HTTPException && error.status === 404,
    );
    await assert.rejects(
      retryForwardDelivery(t.env, t.box.organizationId, entry.id, row.revision - 1),
      (error) => error instanceof HTTPException && error.status === 409,
    );
    row = await retryForwardDelivery(t.env, t.box.organizationId, entry.id, row.revision);
    assert.equal(row.state, "retry");
    assert.equal(row.attempts, 1);
    const ambiguous: ForwardTransport = {
      ...t.transport,
      send: async () => {
        throw new Error("unknown outcome");
      },
    };
    await processForwardDeliveries(t.env, { transport: ambiguous, now: Date.now() + 1000 });
    row = await t.read(entry.id);
    assert.equal(row.state, "unknown");
    assert.equal(row.attempts, 2);
    await assert.rejects(
      retryForwardDelivery(t.env, t.box.organizationId, entry.id, row.revision),
      (error) => error instanceof HTTPException && error.status === 409,
    );
    row = await resolveUnknownForwardDelivery(t.env, t.box.organizationId, entry.id, {
      revision: row.revision,
      outcome: "not_sent",
    });
    assert.equal(row.state, "retry");
    assert.equal(row.attempts, 2);
    await processForwardDeliveries(t.env, { transport: t.transport, now: Date.now() + 1000 });
    row = await t.read(entry.id);
    assert.equal(row.state, "sent");
    assert.equal(row.attempts, 3);
    const reported = await t.seed({ state: "unknown", attempts: 1 });
    row = await t.read(reported.id);
    row = await resolveUnknownForwardDelivery(t.env, t.box.organizationId, reported.id, {
      revision: row.revision,
      outcome: "sent",
    });
    assert.equal(row.state, "sent");
    assert.equal(row.reason, "admin_confirmed_sent");
    assert.equal(row.attempts, 1);
  } finally {
    await t.dispose();
  }
});
test("a lost success database receipt never authorizes a resend, whether acceptance committed or sending remains unsettled", async () => {
  const t = await setup(),
    originalDB = t.env.DB;
  try {
    const entry = await t.seed();
    let failure: "before" | "after" | null = "before";
    t.env.DB = new Proxy(originalDB, {
      get(target, key) {
        if (key === "prepare")
          return (query: string) => {
            const statement = target.prepare(query);
            if (
              !query.startsWith('update "forward_delivery"') ||
              !query.split(" returning ")[0]!.includes('"provider_message_id"')
            )
              return statement;
            function wrap(value: D1PreparedStatement): D1PreparedStatement {
              return new Proxy(value, {
                get(prepared, property) {
                  if (property === "bind")
                    return (...args: unknown[]) => wrap(prepared.bind(...args));
                  if (property === "raw")
                    return async () => {
                      if (failure === "before")
                        throw new Error("success receipt write unavailable");
                      const result = await prepared.raw();
                      if (failure === "after") throw new Error("success commit receipt lost");
                      return result;
                    };
                  const result: unknown = Reflect.get(prepared, property);
                  return typeof result === "function" ? result.bind(prepared) : result;
                },
              });
            }
            return wrap(statement);
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(processForwardDeliveries(t.env, { transport: t.transport, now: t.now }));
    let row = await t.read(entry.id);
    assert.equal(row.state, "processing");
    assert.equal(row.phase, "sending");
    assert.equal(t.sent.length, 1);
    failure = null;
    await processForwardDeliveries(t.env, { transport: t.transport, now: row.leaseUntil + 1 });
    row = await t.read(entry.id);
    assert.equal(row.state, "unknown");
    assert.equal(t.sent.length, 1);
    const committed = await t.seed();
    failure = "after";
    await assert.rejects(processForwardDeliveries(t.env, { transport: t.transport, now: t.now }));
    row = await t.read(committed.id);
    assert.equal(row.state, "sent");
    assert.equal(t.sent.length, 2);
    failure = null;
    await processForwardDeliveries(t.env, { transport: t.transport, now: t.now + 86400000 });
    assert.equal(t.sent.length, 2);
    assert.equal((await t.read(committed.id)).state, "sent");
  } finally {
    t.env.DB = originalDB;
    await t.dispose();
  }
});
test("unknown non-acceptance can be recorded truthfully after policy revocation or the send cap, without scheduling another copy", async () => {
  const t = await setup();
  try {
    const capped = await t.seed({ state: "unknown", attempts: 5 });
    let row = await t.read(capped.id);
    row = await resolveUnknownForwardDelivery(t.env, t.box.organizationId, capped.id, {
      revision: row.revision,
      outcome: "not_sent",
    });
    assert.equal(row.state, "failed");
    assert.equal(row.reason, "attempts_exhausted");
    assert.equal(row.attempts, 5);
    const revoked = await t.seed({ state: "unknown", attempts: 1 });
    await t.db
      .update(forwardDestination)
      .set({ state: "disabled", revision: 1 })
      .where(eq(forwardDestination.id, t.destinationId));
    row = await t.read(revoked.id);
    row = await resolveUnknownForwardDelivery(t.env, t.box.organizationId, revoked.id, {
      revision: row.revision,
      outcome: "not_sent",
    });
    assert.equal(row.state, "failed");
    assert.equal(row.reason, "operator_not_sent");
    await assert.rejects(
      retryForwardDelivery(t.env, t.box.organizationId, row.id, row.revision),
      (error) => error instanceof HTTPException && error.status === 409,
    );
    await processForwardDeliveries(t.env, { transport: t.transport, now: t.now + 86400000 });
    assert.equal(t.sent.length, 0);
  } finally {
    await t.dispose();
  }
});
