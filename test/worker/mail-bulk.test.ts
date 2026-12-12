import assert from "node:assert/strict";
import { test } from "node:test";
import { eq, inArray } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox } from "../../src/worker/db/schema/index.ts";

test("bulk changes apply per message, skip what cannot change and stay in the workspace", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("bulk-owner@example.test"),
      other = await t.signUp("bulk-other@example.test"),
      db = createDb(t.env.DB);
    const call = (path: string, method: string, body?: unknown, cookie = owner.cookie) =>
      t.request(path, {
        method,
        cookie,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const firstBox = async (cookie: string) => {
      const boxes = (await (await call("/api/mailboxes", "GET", undefined, cookie)).json()) as {
        mailboxes: { id: string }[];
      };
      const [row] = await db.select().from(mailbox).where(eq(mailbox.id, boxes.mailboxes[0]!.id));
      assert.ok(row);
      return row;
    };
    const box = await firstBox(owner.cookie),
      otherBox = await firstBox(other.cookie);
    const incoming = async (
      target: typeof box,
      overrides: Partial<typeof mail.$inferInsert> = {},
    ) => {
      const [row] = await db
        .insert(mail)
        .values({
          id: crypto.randomUUID(),
          organizationId: target.organizationId,
          mailboxId: target.id,
          from: "news@remote.example.test",
          to: target.address,
          subject: "Digest",
          text: "Body",
          source: "inbound",
          unread: true,
          receivedAt: new Date().toISOString(),
          ...overrides,
        })
        .returning();
      return row!;
    };
    const a = await incoming(box),
      b = await incoming(box),
      spam = await incoming(box, { folder: "spam", spamVerdict: "spam" }),
      foreign = await incoming(otherBox);

    // Spam cannot move to Inbox without Not spam; a foreign id is not found.
    const moved = await call("/api/mail/bulk", "POST", {
      ids: [a.id, b.id, spam.id, foreign.id, a.id],
      patch: { folder: "inbox", unread: false },
    });
    assert.equal(moved.status, 200, await moved.clone().text());
    const result = (await moved.json()) as {
      messages: { id: string; folder: string; unread: boolean }[];
      skipped: { id: string; reason: string }[];
    };
    assert.deepEqual(result.messages.map((m) => m.id).sort(), [a.id, b.id].sort());
    assert.ok(result.messages.every((m) => m.folder === "inbox" && !m.unread));
    assert.deepEqual(result.skipped.map((s) => s.id).sort(), [spam.id, foreign.id].sort());
    // Only changeable state returns; no bodies or workspace ids.
    assert.ok(!JSON.stringify(result).includes("organizationId"));
    assert.ok(result.messages.every((m) => !("text" in m) && !("subject" in m)));
    const tooMany = Array.from({ length: 51 }, (_, i) => `id-${i}`);
    assert.equal(
      (await call("/api/mail/bulk", "POST", { ids: tooMany, patch: { unread: false } })).status,
      422,
    );

    const rows = await db
      .select()
      .from(mail)
      .where(inArray(mail.id, [spam.id, foreign.id]));
    assert.ok(rows.every((row) => row.unread));

    const categories = (await (await call("/api/categories", "GET")).json()) as {
      categories: { id: string; name: string }[];
    };
    const updates = categories.categories.find((c) => c.name === "Updates")!;
    const filed = await call("/api/mail/bulk", "POST", {
      ids: [a.id, b.id],
      patch: { categoryId: updates.id },
    });
    assert.equal(filed.status, 200);
    const stored = await db
      .select()
      .from(mail)
      .where(inArray(mail.id, [a.id, b.id]));
    assert.ok(stored.every((row) => row.categoryId === updates.id && row.confidence === null));

    // A foreign category, a spam move or an empty patch fails the whole request.
    const foreignCategory = (
      (await (await call("/api/categories", "GET", undefined, other.cookie)).json()) as {
        categories: { id: string }[];
      }
    ).categories[0]!.id;
    assert.equal(
      (
        await call("/api/mail/bulk", "POST", {
          ids: [a.id],
          patch: { categoryId: foreignCategory },
        })
      ).status,
      404,
    );
    assert.equal(
      (await call("/api/mail/bulk", "POST", { ids: [a.id], patch: { folder: "spam" } })).status,
      422,
    );
    assert.equal((await call("/api/mail/bulk", "POST", { ids: [a.id], patch: {} })).status, 422);
    assert.equal(
      (await call("/api/mail/bulk", "POST", { ids: [], patch: { unread: true } })).status,
      422,
    );
    assert.equal(
      (await call("/api/mail/bulk", "POST", { ids: [a.id], patch: { unread: true } }, "")).status,
      401,
    );
  } finally {
    await t.dispose();
  }
});
