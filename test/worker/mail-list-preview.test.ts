import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox } from "../../src/worker/db/schema/index.ts";
import { getMail, MAIL_LIST_PREVIEW_CHARS, mailPage } from "../../src/core/contracts/mail.ts";

test("list rows carry a body preview only when the client asks, and the message keeps its body", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("preview-owner@example.test", "Preview Owner");
    const db = createDb(t.env.DB);
    const [box] = await db.select().from(mailbox);
    const long = `${"é".repeat(MAIL_LIST_PREVIEW_CHARS)}needle at the end`;
    for (const [id, text, minute] of [
      ["long", long, 2],
      ["short", "A short body.", 1],
    ] as const)
      await db.insert(mail).values({
        id,
        organizationId: box!.organizationId,
        mailboxId: box!.id,
        from: "sender@example.test",
        to: box!.address,
        subject: id,
        text,
        receivedAt: `2026-10-31T10:0${minute}:00.000Z`,
      });
    const list = async (query: string) => {
      const response = await t.request(`/api/mail?${query}`, { cookie: owner.cookie });
      assert.equal(response.status, 200);
      return mailPage.parse(await response.json()).messages;
    };
    // Older tabs and the app send no `body`: whole bodies, no preview flag.
    const whole = await list("folder=inbox");
    assert.equal(whole.find((row) => row.id === "long")?.text, long);
    assert.ok(whole.every((row) => row.preview === undefined));

    const previews = await list("folder=inbox&body=preview");
    const cut = previews.find((row) => row.id === "long")!;
    assert.equal(cut.preview, true);
    assert.equal(cut.text, "é".repeat(MAIL_LIST_PREVIEW_CHARS));
    const short = previews.find((row) => row.id === "short")!;
    assert.equal(short.text, "A short body.");
    assert.equal(short.preview, undefined);
    // Search still reads the whole body; only the returned text is cut.
    assert.deepEqual(
      (await list("q=needle&body=preview")).map((row) => row.id),
      ["long"],
    );
    const read = await t.request("/api/mail/long", { cookie: owner.cookie });
    assert.equal(getMail.response.parse(await read.json()).message.text, long);
  } finally {
    await t.dispose();
  }
});
