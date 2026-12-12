import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox, mailSenderRule } from "../../src/worker/db/schema/index.ts";
import { listBlockedSenders } from "../../src/core/contracts/mail-spam.ts";

test("blocked senders list and unblock only this workspace's blocks", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("blocks-owner@example.test", "Blocks Owner");
    const other = await t.signUp("blocks-other@example.test", "Blocks Other");
    const db = createDb(t.env.DB);
    const boxes = await db.select().from(mailbox);
    const box = boxes.find((row) => row.name === "Blocks Owner")!;
    const foreign = boxes.find((row) => row.name === "Blocks Other")!;
    const arrival = (id: string, from: string, senderDmarc: "pass" | "none") =>
      db.insert(mail).values({
        id,
        organizationId: box.organizationId,
        mailboxId: box.id,
        from,
        to: box.address,
        subject: "Offer",
        text: "Offer",
        source: "inbound",
        senderDmarc,
        receivedAt: new Date().toISOString(),
      });
    await arrival("verified", "Promo@Example.test", "pass");
    await arrival("unverified", "forged@example.test", "none");
    const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
      t.request(path, {
        cookie,
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const list = async (cookie = owner.cookie) => {
      const response = await call("/api/mail-sender-blocks", "GET", undefined, cookie);
      assert.equal(response.status, 200);
      return listBlockedSenders.response.parse(await response.json()).senders;
    };

    assert.equal((await t.request("/api/mail-sender-blocks")).status, 401);
    assert.deepEqual(await list(), []);
    // Block sender is Mark as spam: it remembers only a verified sender.
    for (const id of ["verified", "unverified"]) {
      const response = await call(`/api/mail/${id}/spam`, "POST", {
        verdict: "spam",
        revision: 0,
      });
      assert.equal(response.status, 200);
    }
    // An allow rule and another workspace's block are not listed.
    await db.insert(mailSenderRule).values([
      {
        id: "allowed",
        organizationId: box.organizationId,
        sender: "friend@example.test",
        verdict: "allow",
        updatedAt: Date.now(),
      },
      {
        id: "foreign-block",
        organizationId: foreign.organizationId,
        sender: "promo@example.test",
        verdict: "block",
        updatedAt: Date.now(),
      },
    ]);
    const blocked = await list();
    assert.deepEqual(
      blocked.map((entry) => entry.sender),
      ["promo@example.test"],
    );
    assert.deepEqual(Object.keys(blocked[0]!).sort(), ["id", "sender", "updatedAt"]);

    // Foreign, allow and unknown IDs are not found and change nothing.
    for (const id of ["foreign-block", "allowed", "missing"])
      assert.equal((await call(`/api/mail-sender-blocks/${id}`, "DELETE")).status, 404, id);
    assert.equal(
      (await call(`/api/mail-sender-blocks/${blocked[0]!.id}`, "DELETE", undefined, other.cookie))
        .status,
      404,
    );
    assert.equal(
      (await t.request(`/api/mail-sender-blocks/${blocked[0]!.id}`, { method: "DELETE" })).status,
      401,
    );

    const removed = await call(`/api/mail-sender-blocks/${blocked[0]!.id}`, "DELETE");
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { removed: true });
    assert.deepEqual(await list(), []);
    assert.equal((await call(`/api/mail-sender-blocks/${blocked[0]!.id}`, "DELETE")).status, 404);
    // The other workspace's block and the allow rule remain.
    assert.deepEqual(
      (await db.select({ id: mailSenderRule.id }).from(mailSenderRule)).map((r) => r.id).sort(),
      ["allowed", "foreign-block"],
    );
    assert.equal((await list(other.cookie)).length, 1);
    // Unblocking leaves the message itself in Spam.
    const [message] = await db.select().from(mail).where(eq(mail.id, "verified"));
    assert.equal(message?.folder, "spam");
  } finally {
    await t.dispose();
  }
});
