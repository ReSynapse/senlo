import assert from "node:assert/strict";
import { test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  mail,
  mailAttachment,
  mailbox,
  mailOriginal,
  mailSendAttempt,
} from "../../src/worker/db/schema/index.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import { purgeExpiredMail } from "../../src/worker/mail-retention.ts";
import { DAY_MS, SERVICE_POLICY } from "../../src/core/contracts/service-policy.ts";
import { purgeRetiredObjects } from "../../src/worker/object-purge.ts";
import { afterPurgeDelay, retiredAt } from "../support/object-purge.ts";

const text = new TextEncoder();
function raw(address: string, id: string) {
  return text.encode(
    [
      "From: Sender <sender@external.example.test>",
      `To: ${address}`,
      `Subject: Retained ${id}`,
      `Message-ID: <${id}@external.example.test>`,
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="files"',
      "",
      "--files",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Body",
      "--files",
      "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="file.bin"',
      "Content-Transfer-Encoding: base64",
      "",
      "AAECA//+",
      "--files--",
      "",
    ].join("\r\n"),
  );
}

async function setup() {
  const t = await createTestApp(),
    owner = await t.signUp("retention-owner@example.test", "Owner"),
    db = createDb(t.env.DB);
  await t.request("/api/mailboxes", { cookie: owner.cookie });
  const [box] = await db.select().from(mailbox);
  assert.ok(box);
  async function deliver(id: string) {
    const bytes = raw(box!.address, id);
    const receipt = await receiveInbound(
      {
        from: "sender@external.example.test",
        to: box!.address,
        rawSize: bytes.length,
        raw: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        headers: new Headers(),
        setReject() {},
        forward: async () => ({ messageId: "unused" }),
        reply: async () => ({ messageId: "unused" }),
      },
      t.env,
      { waitUntil() {} },
      { dispatchForwarding: false },
    );
    assert.ok(receipt);
    return receipt.mailId;
  }
  const move = async (id: string, folder: string) =>
    assert.equal(
      (
        await t.request(`/api/mail/${id}`, {
          cookie: owner.cookie,
          method: "PATCH",
          body: JSON.stringify({ folder }),
        })
      ).status,
      200,
    );
  const changedAt = async (id: string) =>
    (await db.select({ at: mail.folderChangedAt }).from(mail).where(eq(mail.id, id)))[0]?.at;
  const age = (id: string, at: number) =>
    t.env.DB.prepare("UPDATE mail SET folder_changed_at=? WHERE id=?").bind(at, id).run();
  return { ...t, db, box, owner, deliver, move, changedAt, age };
}

test("Every insert and folder move records when the message entered its folder", async () => {
  const t = await setup();
  try {
    const before = Date.now();
    const id = await t.deliver("stamp");
    const delivered = await t.changedAt(id);
    assert.ok(delivered && delivered >= before - 1000);
    await t.age(id, 1);
    await t.move(id, "trash");
    const trashed = await t.changedAt(id);
    assert.ok(trashed && trashed >= before - 1000);
    // A move path that bypasses the API (spam verdicts, rules) is stamped by the trigger too.
    await t.age(id, 1);
    await t.env.DB.prepare("UPDATE mail SET folder='spam' WHERE id=?").bind(id).run();
    assert.ok(((await t.changedAt(id)) ?? 0) >= before - 1000);
    // Other column updates keep the timestamp.
    await t.age(id, 5);
    await t.env.DB.prepare("UPDATE mail SET unread=0 WHERE id=?").bind(id).run();
    assert.equal(await t.changedAt(id), 5);
  } finally {
    await t.dispose();
  }
});

test("Retention deletes Trash and Spam only after their retention age, with files and originals", async () => {
  const t = await setup();
  try {
    const now = Date.now();
    const [oldTrash, oldSpam, youngTrash, oldInbox] = await Promise.all(
      ["old-trash", "old-spam", "young-trash", "old-inbox"].map(t.deliver),
    );
    await t.move(oldTrash!, "trash");
    await t.move(youngTrash!, "trash");
    await t.env.DB.prepare("UPDATE mail SET folder='spam' WHERE id=?").bind(oldSpam).run();
    await t.age(oldTrash!, now - SERVICE_POLICY.trashRetentionDays * DAY_MS - 1);
    await t.age(oldSpam!, now - SERVICE_POLICY.spamRetentionDays * DAY_MS - 1);
    await t.age(youngTrash!, now - (SERVICE_POLICY.trashRetentionDays - 1) * DAY_MS);
    await t.age(oldInbox!, 1);
    const files = await t.db
      .select()
      .from(mailAttachment)
      .where(inArray(mailAttachment.mailId, [oldTrash!, oldSpam!]));
    assert.equal(files.length, 2);

    assert.deepEqual(await purgeExpiredMail(t.env, now), { deleted: 2, more: false });
    const left = await t.db.select({ id: mail.id }).from(mail);
    assert.deepEqual(left.map((row) => row.id).sort(), [youngTrash!, oldInbox!].sort());
    assert.equal(
      (
        await t.db
          .select()
          .from(mailOriginal)
          .where(inArray(mailOriginal.mailId, [oldTrash!]))
      ).length,
      0,
    );
    // Retired with the deletion; the delayed purge removes them (ADR 0157).
    for (const file of files) assert.notEqual(await retiredAt(t.env, file.objectKey), null);
    await purgeRetiredObjects(t.env, afterPurgeDelay());
    for (const file of files) assert.equal(await t.env.MAIL_FILES!.get(file.objectKey), null);
    assert.deepEqual(await purgeExpiredMail(t.env, now), { deleted: 0, more: false });
  } finally {
    await t.dispose();
  }
});

test("Retention keeps restored messages and waits for unsettled delivery", async () => {
  const t = await setup();
  try {
    const now = Date.now();
    const [restored, sending] = await Promise.all(["restored", "sending"].map(t.deliver));
    await t.move(restored!, "trash");
    await t.age(restored!, 1);
    // Moving out and back in restarts the retention clock.
    await t.move(restored!, "inbox");
    await t.move(restored!, "trash");
    await t.move(sending!, "trash");
    await t.age(sending!, 1);
    await t.db.insert(mailSendAttempt).values({
      id: crypto.randomUUID(),
      organizationId: t.box.organizationId,
      mailId: sending!,
      mailboxId: t.box.id,
      origin: "live",
      state: "unknown",
      createdAt: now,
      updatedAt: now,
      snapshot: {
        from: t.box.address,
        to: "private@example.test",
        cc: "",
        bcc: "",
        subject: "Private subject",
        revision: 0,
        payloadHash: "a".repeat(64),
        attachmentRevision: 0,
      },
    } as typeof mailSendAttempt.$inferInsert);
    assert.deepEqual(await purgeExpiredMail(t.env, now), { deleted: 0, more: false });
    assert.equal((await t.db.select().from(mail)).length, 2);
  } finally {
    await t.dispose();
  }
});
