import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox } from "../../src/worker/db/schema/index.ts";
import { eq } from "drizzle-orm";
import { agentMailPage } from "../../src/core/contracts/agents.ts";

test("agent search bounds previews before transfer, matches full bodies, and preserves owned paging", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("summary-owner@example.test", "Summary Owner");
    const other = await t.signUp("summary-other@example.test", "Other");
    const db = createDb(t.env.DB);
    const boxes = await db.select().from(mailbox);
    const box = boxes.find((row) => row.name === "Summary Owner")!;
    const foreign = boxes.find((row) => row.name === "Other")!;
    const text = "😀".repeat(50000) + " BodyOnlyNeedle";
    const rows = Array.from({ length: 55 }, (_, i) => ({
      id: `summary-${String(i).padStart(2, "0")}`,
      organizationId: box.organizationId,
      mailboxId: box.id,
      from: "sender@example.test",
      to: box.address,
      senderName: "😀".repeat(1000),
      subject: "😀".repeat(1000) + " 10%_done",
      text,
      spamVerdict: "not_spam" as const,
      spamSource: "trusted_provider" as const,
      spamRevision: Number.MAX_SAFE_INTEGER,
      spamClassifiedAt: "2026-10-16T19:00:00.000Z",
      receivedAt: "2026-10-09T10:00:00.000Z",
    }));
    for (const row of rows) await db.insert(mail).values(row);
    await db.insert(mail).values({
      ...rows[0]!,
      id: "foreign-summary",
      organizationId: foreign.organizationId,
      mailboxId: foreign.id,
    });
    const search = await t.request("/api/agent/mail?q=BodyOnlyNeedle", { cookie: owner.cookie });
    assert.equal(search.status, 200);
    const raw = await search.text();
    assert.ok(
      new TextEncoder().encode(raw).length < 128 * 1024,
      `oversized summary page: ${raw.length}`,
    );
    const first = agentMailPage.parse(JSON.parse(raw));
    assert.equal(first.messages.length, 50);
    assert.ok(first.nextCursor);
    const summary = first.messages[0]!;
    assert.equal(Array.from(summary.preview).length, 240);
    assert.equal(summary.textBytes, new TextEncoder().encode(text).length);
    assert.equal(Array.from(summary.subject).length, 160);
    assert.equal(summary.spamVerdict, "not_spam");
    assert.equal(summary.spamSource, "trusted_provider");
    assert.equal(summary.spamRevision, Number.MAX_SAFE_INTEGER);
    assert.equal(summary.spamClassifiedAt, "2026-10-16T19:00:00.000Z");
    assert.equal(summary.previewTruncated, true);
    assert.equal(summary.headersTruncated, true);
    assert.ok(!("text" in summary));
    assert.ok(!("organizationId" in summary));
    const link = new URL(summary.url);
    assert.equal(link.origin, "https://app.test");
    assert.equal(link.searchParams.get("workspace"), box.organizationId);
    assert.equal(link.searchParams.get("mail"), summary.id);
    const full = await t.request(`/api/mail/${summary.id}`, { cookie: owner.cookie });
    assert.equal(((await full.json()) as { message: { text: string } }).message.text, text);
    const second = agentMailPage.parse(
      await (
        await t.request(`/api/agent/mail?q=BodyOnlyNeedle&cursor=${first.nextCursor}`, {
          cookie: owner.cookie,
        })
      ).json(),
    );
    assert.equal(second.messages.length, 5);
    assert.equal(second.nextCursor, null);
    assert.equal(new Set([...first.messages, ...second.messages].map((row) => row.id)).size, 55);
    const wildcard = await t.request("/api/agent/mail?q=10%25_", { cookie: owner.cookie });
    assert.equal(agentMailPage.parse(await wildcard.json()).messages.length, 50);
    assert.equal((await t.request("/api/agent/mail", {})).status, 401);
    assert.equal(
      (await t.request("/api/agent/mail?q=" + "x".repeat(201), { cookie: owner.cookie })).status,
      422,
    );
    assert.equal(
      (await t.request(`/api/agent/mail?cursor=${summary.id}`, { cookie: other.cookie })).status,
      404,
    );
    assert.equal(
      (await t.request("/api/agent/mail?cursor=foreign-summary", { cookie: owner.cookie })).status,
      404,
    );
    // Embedded NUL must not make omitted bytes look like complete content.
    await db
      .update(mail)
      .set({ text: "short\u0000" + "x".repeat(1000), subject: "NulFixture" })
      .where(eq(mail.id, summary.id));
    const nul = agentMailPage.parse(
      await (await t.request("/api/agent/mail?q=NulFixture", { cookie: owner.cookie })).json(),
    ).messages[0]!;
    assert.equal(nul.textBytes, 1006);
    assert.equal(nul.previewTruncated, true);
    const afterNul = agentMailPage.parse(
      await (
        await t.request("/api/agent/mail?q=" + "x".repeat(20), { cookie: owner.cookie })
      ).json(),
    );
    assert.deepEqual(
      afterNul.messages.map((item) => item.id),
      [summary.id],
    );
    const uiAfterNul = await t.request("/api/mail?q=" + "X".repeat(20), { cookie: owner.cookie });
    assert.equal(uiAfterNul.status, 200);
    assert.deepEqual(
      ((await uiAfterNul.json()) as { messages: { id: string }[] }).messages.map((item) => item.id),
      [summary.id],
    );
  } finally {
    await t.dispose();
  }
});
