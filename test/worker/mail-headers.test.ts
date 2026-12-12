import assert from "node:assert/strict";
import { test } from "node:test";
import PostalMime from "postal-mime";
import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox, mailOriginal } from "../../src/worker/db/schema/index.ts";
import { extractMailHeaders, hydrateMailHeaders } from "../../src/worker/mail-headers.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import {
  beginImport,
  registerEntries,
  importMessage,
  contentDigest,
} from "../../src/worker/mail-transfer.ts";
import { importEntryInput, importJobInput } from "../../src/core/contracts/mail-transfer.ts";
import { workspaceObject } from "../../src/worker/object-encryption.ts";

const text = new TextEncoder();
const refs = Array.from(
  { length: 120 },
  (_, index) => `<historical-message-${index}@example.test>`,
);
function mime(includeBcc = true) {
  return text.encode(
    [
      "From: Original <sender@example.test>",
      "To: Team: Alice <ALICE@example.test>, Bob <bob@example.test>;",
      "Cc: Reviewers: Carol <carol@example.test>, Dave <dave@example.test>;",
      "Cc: CAROL@example.test",
      ...(includeBcc ? ["Bcc: hidden@example.test"] : []),
      "Reply-To: Helpdesk: primary@example.test, secondary@example.test;",
      "Message-ID: <actual-wire-id@example.test>",
      "In-Reply-To: <parent@example.test>",
      `References: ${refs.slice(0, 60).join(" ")}`,
      `References: ${refs.slice(60).join(" ")}`,
      "Subject: Source header fidelity",
      "Date: Mon, 1 Jan 2024 09:30:00 +0000",
      "",
      "Preserved body.",
      "",
    ].join("\r\n"),
  );
}
async function setup() {
  const t = await createTestApp();
  await t.signUp("headers-owner@example.test", "Header Owner");
  const db = createDb(t.env.DB),
    [firstBox] = await db.select().from(mailbox);
  assert.ok(firstBox);
  const box = firstBox;
  async function imported(raw = mime()) {
    const job = await beginImport(
      db,
      box.organizationId,
      importJobInput.parse({
        id: crypto.randomUUID(),
        mailboxId: box.id,
        name: "Header import",
        source: "eml",
        expectedCount: 1,
      }),
    );
    const [entry] = await registerEntries(t.env, box.organizationId, job.id, [
      importEntryInput.parse({
        sourceKey: await contentDigest(raw),
        filename: "source.eml",
        sha256: await contentDigest(raw),
        size: raw.length,
        receivedAt: "2024-01-01T09:30:00.000Z",
      }),
    ]);
    const result = await importMessage(t.env, box.organizationId, job.id, entry!.id, raw);
    const [message] = await db.select().from(mail).where(eq(mail.id, result.mailId!));
    assert.ok(message);
    return message;
  }
  return { ...t, db, box, imported };
}
test("source header normalization preserves groups, duplicate fields and every valid reference beyond outbound limits", async () => {
  const normalized = extractMailHeaders(await new PostalMime().parse(mime()));
  assert.equal(normalized.headersKnown, true);
  assert.deepEqual(normalized.headerTo, ["alice@example.test", "bob@example.test"]);
  assert.equal(normalized.cc, "carol@example.test, dave@example.test");
  assert.equal(normalized.bcc, "hidden@example.test");
  assert.deepEqual(normalized.replyTo, ["primary@example.test", "secondary@example.test"]);
  assert.equal(normalized.rfcMessageId, "<actual-wire-id@example.test>");
  assert.deepEqual(normalized.inReplyTo, ["<parent@example.test>"]);
  assert.deepEqual(normalized.references, refs);
  assert.ok(normalized.references.join(" ").length > 2048);
  const largeTo = Array.from({ length: 75 }, (_, index) => `recipient-${index}@example.test`);
  const many = extractMailHeaders(
    await new PostalMime().parse(
      text.encode(`To: ${largeTo.join(", ")}\r\nSubject: Large source\r\n\r\nBody`),
    ),
  );
  assert.deepEqual(many.headerTo, largeTo);
  assert.equal(many.headersKnown, true);
  const ambiguous = extractMailHeaders(
    await new PostalMime().parse(
      text.encode("Message-ID: <one@example.test>\r\nMessage-ID: <two@example.test>\r\n\r\nBody"),
    ),
  );
  assert.equal(ambiguous.rfcMessageId, null);
  assert.equal(ambiguous.headersKnown, true);
});
test("live delivery keeps actual envelope separate from MIME To and never invents Bcc recipients", async () => {
  const t = await setup();
  try {
    const raw = mime(false),
      rejections: string[] = [];
    const receipt = await receiveInbound(
      {
        from: "sender@example.test",
        to: t.box.address,
        rawSize: raw.length,
        raw: new ReadableStream({
          start(controller) {
            controller.enqueue(raw);
            controller.close();
          },
        }),
        headers: new Headers(),
        setReject: (reason) => {
          rejections.push(reason);
        },
        forward: async () => ({ messageId: "unused" }),
        reply: async () => ({ messageId: "unused" }),
      },
      t.env,
      { waitUntil: () => {} },
      { dispatchForwarding: false },
    );
    assert.deepEqual(rejections, []);
    assert.ok(receipt);
    const [message] = await t.db.select().from(mail).where(eq(mail.id, receipt.mailId));
    assert.ok(message);
    assert.equal(message.to, t.box.address);
    assert.equal(message.envelopeTo, t.box.address);
    assert.deepEqual(message.headerTo, ["alice@example.test", "bob@example.test"]);
    assert.equal(message.bcc, "");
    assert.equal(message.cc, "carol@example.test, dave@example.test");
    assert.equal(message.rfcMessageId, "<actual-wire-id@example.test>");
    assert.deepEqual(message.references, refs);
    const [original] = await t.db.select().from(mailOriginal);
    assert.ok(original);
    assert.deepEqual(
      new Uint8Array(await (await t.env.MAIL_FILES!.get(original.objectKey))!.arrayBuffer()),
      raw,
    );
  } finally {
    await t.dispose();
  }
});
test("legacy hydration verifies owned originals, leaves missing-source reads usable and blocks authoritative replies on corruption", async () => {
  const t = await setup();
  try {
    const imported = await t.imported();
    await t.db
      .update(mail)
      .set({
        headersKnown: false,
        cc: "",
        bcc: "",
        headerTo: [],
        replyTo: [],
        rfcMessageId: null,
        inReplyTo: [],
        references: [],
        envelopeTo: "known-envelope@example.test",
      })
      .where(eq(mail.id, imported.id));
    const unknown = (await t.db.select().from(mail).where(eq(mail.id, imported.id)))[0]!;
    const hydrated = await hydrateMailHeaders(t.env, unknown, { required: true });
    assert.equal(hydrated.headersKnown, true);
    assert.equal(hydrated.cc, "carol@example.test, dave@example.test");
    assert.equal(hydrated.envelopeTo, "known-envelope@example.test");
    assert.deepEqual(hydrated.references, refs);
    await assert.rejects(
      hydrateMailHeaders(t.env, { ...unknown, organizationId: "foreign" }),
      (error) => error instanceof HTTPException && error.status === 404,
    );
    await t.db.update(mail).set({ headersKnown: false }).where(eq(mail.id, imported.id));
    const [original] = await t.db.select().from(mailOriginal);
    assert.ok(original);
    await t.env.MAIL_FILES!.put(original.objectKey, new Uint8Array(original.size).fill(77), {
      customMetadata: workspaceObject(original.organizationId),
    });
    const readable = await hydrateMailHeaders(t.env, unknown);
    assert.equal(readable.text, imported.text);
    assert.equal(readable.headersKnown, false);
    await assert.rejects(
      hydrateMailHeaders(t.env, unknown, { required: true }),
      (error) => error instanceof HTTPException && error.status === 503,
    );
    await t.db.update(mail).set({ hasOriginal: false }).where(eq(mail.id, imported.id));
    const legacy = await hydrateMailHeaders(t.env, unknown, { required: true });
    assert.equal(legacy.headersKnown, false);
  } finally {
    await t.dispose();
  }
});
