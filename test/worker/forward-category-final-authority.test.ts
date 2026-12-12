import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { registerStorageFailureDiagnostics } from "../support/storage-diagnostics.ts";
import { FORWARD_CATEGORY_MIN_CONFIDENCE } from "../../src/core/contracts/mail-forwarding.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  category,
  forwardDelivery,
  forwardDestination,
  forwardRule,
  mail,
  mailbox,
  mailOriginal,
} from "../../src/worker/db/schema/index.ts";
import {
  ownedForwardDelivery,
  processForwardDeliveries,
  reviewHeldForwardDelivery,
} from "../../src/worker/forward-delivery.ts";
import { contentDigest } from "../../src/worker/mail-transfer.ts";
import { forwardWireBytes, type ForwardWireMessage } from "../../src/worker/forward-transport.ts";
import { workspaceObject } from "../../src/worker/object-encryption.ts";

registerStorageFailureDiagnostics();

async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    await t.signUp("category-final-owner@example.test");
    const db = createDb(t.env.DB),
      [box] = await db.select().from(mailbox);
    assert.ok(box);
    const organizationId = box.organizationId;
    const categories = await db
        .select()
        .from(category)
        .where(eq(category.organizationId, box.organizationId)),
      invoices = categories.find((row) => row.name === "Invoices"),
      work = categories.find((row) => row.name === "Work");
    assert.ok(invoices && work);
    const now = Date.now(),
      destinationId = crypto.randomUUID(),
      ruleId = crypto.randomUUID(),
      mailId = crypto.randomUUID(),
      deliveryId = crypto.randomUUID(),
      originalId = crypto.randomUUID(),
      address = "accounting@external.example.test",
      raw = new TextEncoder().encode(
        `From: billing@remote.example.test\r\nTo: ${box.address}\r\nSubject: Invoice\r\n\r\nInvoice total EUR 1250.00.\r\n`,
      ),
      digest = await contentDigest(raw);
    await db.insert(forwardDestination).values({
      id: destinationId,
      organizationId: box.organizationId,
      address,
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
      name: "Invoices to accounting",
      enabled: true,
      categoryId: invoices.id,
      conditions: { fromContains: "", toContains: "", subjectContains: "", bodyContains: "" },
      createdAt: now,
    });
    await db.insert(mail).values({
      id: mailId,
      organizationId: box.organizationId,
      mailboxId: box.id,
      from: "billing@remote.example.test",
      to: box.address,
      subject: "Invoice",
      text: "Invoice total EUR 1250.00.",
      receivedAt: new Date(now).toISOString(),
      source: "inbound",
      hasOriginal: true,
      categoryId: invoices.id,
      classificationModel: "clef-flash",
      confidence: 95,
    });
    await db.insert(mailOriginal).values({
      id: originalId,
      organizationId: box.organizationId,
      mailboxId: box.id,
      mailId,
      candidateMailId: mailId,
      source: "inbound",
      sourceKey: digest,
      copyKey: mailId,
      sha256: digest,
      size: raw.length,
      objectKey: `originals/${originalId}`,
      metadata: "{}",
      labels: [],
      state: "ready",
      createdAt: now,
    });
    await t.env.MAIL_FILES!.put(`originals/${originalId}`, raw, {
      customMetadata: workspaceObject(box.organizationId),
    });
    await db.insert(forwardDelivery).values({
      id: deliveryId,
      organizationId: box.organizationId,
      mailId,
      mailboxId: box.id,
      destinationId,
      destinationRevision: 0,
      addressSnapshot: address,
      envelopeFrom: box.address,
      matchingRules: [{ id: ruleId, revision: 0 }],
      state: "held",
      reason: "sender_unverified",
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
    });
    const read = () => ownedForwardDelivery(db, box.organizationId, deliveryId),
      held = await read();
    const released = await reviewHeldForwardDelivery(t.env, box.organizationId, deliveryId, {
      revision: held.revision,
      decision: "release",
    });
    assert.equal(released.state, "pending", "current confident category permits reviewed release");
    const sent: ForwardWireMessage[] = [];
    let preparations = 0;
    async function drain(duringPreparation: () => Promise<void>) {
      await processForwardDeliveries(t.env, {
        deliveryIds: [deliveryId],
        organizationId,
        now: Math.max(Date.now(), released.nextAttemptAt),
        transport: {
          provider: "captured-test",
          async prepare() {
            preparations++;
            await duringPreparation();
          },
          async send(message) {
            sent.push(message);
            return { messageId: "captured-category-final" };
          },
        },
      });
      assert.equal(preparations, 1, "current preflight category allowed transport preparation");
      return read();
    }
    return { ...t, db, box, work, ruleId, mailId, deliveryId, raw, sent, drain };
  });
}

const categoryChanges = [
  { name: "a different category", changes: { categoryId: "other" } },
  { name: "confidence below the forwarding threshold", changes: { confidence: 79 } },
] as const;

for (const scenario of categoryChanges)
  test(`category authority lost during preparation cancels before sending: ${scenario.name}`, async () => {
    const t = await setup();
    try {
      const row = await t.drain(async () => {
        await t.db
          .update(mail)
          .set("categoryId" in scenario.changes ? { categoryId: t.work.id } : scenario.changes)
          .where(eq(mail.id, t.mailId));
      });
      assert.equal(row.state, "cancelled");
      assert.equal(row.reason, "authority_changed");
      assert.equal(row.attempts, 0, "lost authority does not consume a provider attempt");
      assert.equal(t.sent.length, 0);
      assert.equal((await t.db.select().from(mail).where(eq(mail.id, t.mailId))).length, 1);
    } finally {
      await t.dispose();
    }
  });

test("the exact forwarding confidence threshold still permits one captured copy", async () => {
  const t = await setup();
  try {
    const row = await t.drain(async () => {
      await t.db
        .update(mail)
        .set({ confidence: FORWARD_CATEGORY_MIN_CONFIDENCE })
        .where(eq(mail.id, t.mailId));
    });
    assert.equal(row.state, "sent");
    assert.equal(row.attempts, 1);
    assert.equal(t.sent.length, 1);
    assert.deepEqual(
      t.sent[0]!.raw,
      await forwardWireBytes(t.env, t.raw, {
        id: t.deliveryId,
        organizationId: t.box.organizationId,
      }),
    );
  } finally {
    await t.dispose();
  }
});

for (const current of [true, false])
  test(`an unconditional rule ${current ? "preserves" : "cannot bypass its stale revision in"} destination OR semantics`, async () => {
    const t = await setup();
    try {
      const unconditionalId = crypto.randomUUID();
      const [saved] = await t.db.select().from(forwardRule).where(eq(forwardRule.id, t.ruleId));
      assert.ok(saved);
      await t.db
        .insert(forwardRule)
        .values({ ...saved, id: unconditionalId, name: "All incoming", categoryId: null });
      await t.db
        .update(forwardDelivery)
        .set({
          matchingRules: [
            { id: t.ruleId, revision: 0 },
            { id: unconditionalId, revision: 0 },
          ],
        })
        .where(eq(forwardDelivery.id, t.deliveryId));
      const row = await t.drain(async () => {
        await t.db.update(mail).set({ categoryId: t.work.id }).where(eq(mail.id, t.mailId));
        if (!current)
          await t.db
            .update(forwardRule)
            .set({ revision: 1 })
            .where(eq(forwardRule.id, unconditionalId));
      });
      assert.equal(row.state, current ? "sent" : "cancelled");
      assert.equal(row.attempts, current ? 1 : 0);
      assert.equal(t.sent.length, current ? 1 : 0);
    } finally {
      await t.dispose();
    }
  });
