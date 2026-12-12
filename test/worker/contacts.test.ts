import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { sendInput } from "../support/send.ts";
import { listContacts } from "../../src/core/contracts/contacts.ts";
import { copyAttachments, listAttachments } from "../../src/core/contracts/attachments.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox } from "../../src/worker/db/schema/index.ts";

async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp("contacts-owner@example.test");
  const foreign = await t.signUp("contacts-foreign@example.test");
  const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const boxOf = async (cookie: string) => {
    const { mailboxes } = (await (await t.request("/api/mailboxes", { cookie })).json()) as {
      mailboxes: { id: string }[];
    };
    const [row] = await createDb(t.env.DB)
      .select()
      .from(mailbox)
      .where(eq(mailbox.id, mailboxes[0]!.id));
    return row!;
  };
  return {
    ...t,
    owner,
    foreign,
    call,
    box: await boxOf(owner.cookie),
    foreignBox: await boxOf(foreign.cookie),
  };
}
type Box = Awaited<ReturnType<typeof setup>>["box"];
function seed(
  t: Awaited<ReturnType<typeof setup>>,
  box: Box,
  row: Partial<typeof mail.$inferInsert> & { from: string; to: string },
) {
  const id = crypto.randomUUID();
  return createDb(t.env.DB)
    .insert(mail)
    .values({
      id,
      organizationId: box.organizationId,
      mailboxId: box.id,
      subject: "Hello",
      text: "Hello",
      source: "inbound",
      receivedAt: new Date().toISOString(),
      ...row,
    })
    .then(() => id);
}
async function draft(t: Awaited<ReturnType<typeof setup>>, cookie = t.owner.cookie, box = t.box) {
  const response = await t.call(
    "/api/mail/drafts",
    "POST",
    { requestId: crypto.randomUUID(), mailboxId: box.id, to: "", subject: "Fwd: Files", text: "" },
    cookie,
  );
  assert.equal(response.status, 201);
  return ((await response.json()) as { message: { id: string } }).message.id;
}

test("contacts suggest people from received and sent mail in this workspace only", async () => {
  const t = await setup();
  try {
    const hour = 60 * 60 * 1000,
      at = (hours: number) => new Date(Date.now() - hours * hour).toISOString();
    await seed(t, t.box, {
      from: "nina@example.test",
      senderName: "Nina Patel",
      to: t.box.address,
      receivedAt: at(5),
    });
    await seed(t, t.box, {
      from: t.box.address,
      to: '"Ninan, Sam" <sam@example.test>',
      headerTo: ["sam@example.test"],
      cc: "nina.cc@example.test",
      folder: "sent",
      originFolder: "sent",
      source: "native",
      receivedAt: at(1),
    });
    // Spam, trash, drafts, sample mail and other workspaces never suggest anyone.
    for (const folder of ["spam", "trash", "drafts"] as const)
      await seed(t, t.box, { from: `nina.${folder}@example.test`, to: t.box.address, folder });
    await seed(t, t.box, { from: "nina.demo@example.test", to: t.box.address, isDemo: true });
    await seed(t, t.foreignBox, { from: "nina.foreign@example.test", to: t.foreignBox.address });

    assert.equal((await t.request("/api/contacts?q=nin")).status, 401);
    assert.equal((await t.call("/api/contacts")).status, 422);
    assert.equal((await t.call(`/api/contacts?q=${"x".repeat(101)}`)).status, 422);
    const response = await t.call("/api/contacts?q=NIN");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    const { contacts } = listContacts.response.parse(await response.json());
    // Both sent recipients share one message's weight; ties read alphabetically.
    assert.deepEqual(contacts, [
      { name: "", address: "nina.cc@example.test" },
      { name: "Ninan, Sam", address: "sam@example.test" },
      { name: "Nina Patel", address: "nina@example.test" },
    ]);
    // Your own address is never a suggestion.
    const own = listContacts.response.parse(
      await (await t.call(`/api/contacts?q=${encodeURIComponent(t.box.address)}`)).json(),
    );
    assert.deepEqual(own.contacts, []);
    const foreign = listContacts.response.parse(
      await (await t.call("/api/contacts?q=nin", "GET", undefined, t.foreign.cookie)).json(),
    );
    assert.deepEqual(
      foreign.contacts.map((contact) => contact.address),
      ["nina.foreign@example.test"],
    );
  } finally {
    await t.dispose();
  }
});

test("forward copies an owned message's files onto an idle draft once, within limits", async () => {
  const t = await setup();
  try {
    const original = await draft(t);
    for (const [filename, body] of [
      ["invoice.pdf", "%PDF-1.4 invoice"],
      ["notes.txt", "Notes"],
    ] as const) {
      const uploaded = await t.call(`/api/mail/${original}/attachments`, "POST", {
        filename,
        type: filename.endsWith(".pdf") ? "application/pdf" : "text/plain",
        content: Buffer.from(body).toString("base64"),
      });
      assert.equal(uploaded.status, 201);
    }
    const sources = listAttachments.response.parse(
      await (await t.call(`/api/mail/${original}/attachments`)).json(),
    ).attachments;
    const forward = await draft(t);
    const path = `/api/mail/${forward}/attachments/copy`;
    const body = { fromMailId: original, attachmentIds: sources.map((file) => file.id) };

    assert.equal(
      (await t.request(path, { method: "POST", body: JSON.stringify(body) })).status,
      401,
    );
    assert.equal(
      (await t.call(path, "POST", { fromMailId: original, attachmentIds: [] })).status,
      422,
    );
    assert.equal((await t.call(path, "POST", { ...body, fromMailId: forward })).status, 422);
    assert.equal((await t.call(path, "POST", { ...body, attachmentIds: ["missing"] })).status, 404);
    const copied = await t.call(path, "POST", body);
    assert.equal(copied.status, 201);
    const { attachments } = copyAttachments.response.parse(await copied.json());
    assert.deepEqual(
      attachments.map((file) => [file.filename, file.size]),
      sources.map((file) => [file.filename, file.size]),
    );
    assert.ok(attachments.every((file) => !sources.some((source) => source.id === file.id)));
    // A retry returns the same copies instead of adding more.
    const retried = copyAttachments.response.parse(await (await t.call(path, "POST", body)).json());
    assert.deepEqual(
      retried.attachments.map((file) => file.id),
      attachments.map((file) => file.id),
    );
    const listed = listAttachments.response.parse(
      await (await t.call(`/api/mail/${forward}/attachments`)).json(),
    ).attachments;
    assert.equal(listed.length, 2);
    const content = await t.call(`/api/mail/${forward}/attachments/${listed[0]!.id}/content`);
    assert.equal(await content.text(), "%PDF-1.4 invoice");
    // The original keeps its files.
    assert.equal(
      listAttachments.response.parse(
        await (await t.call(`/api/mail/${original}/attachments`)).json(),
      ).attachments.length,
      2,
    );

    // Other workspaces see neither message.
    const foreignDraft = await draft(t, t.foreign.cookie, t.foreignBox);
    assert.equal(
      (await t.call(`/api/mail/${foreignDraft}/attachments/copy`, "POST", body, t.foreign.cookie))
        .status,
      404,
    );
    assert.equal((await t.call(path, "POST", body, t.foreign.cookie)).status, 404);

    // The count limit is checked before any bytes are copied.
    const full = await draft(t);
    for (let index = 0; index < 31; index++)
      assert.equal(
        (
          await t.call(`/api/mail/${full}/attachments`, "POST", {
            filename: `f${index}.txt`,
            type: "text/plain",
            content: Buffer.from("x").toString("base64"),
          })
        ).status,
        201,
      );
    assert.equal((await t.call(`/api/mail/${full}/attachments/copy`, "POST", body)).status, 413);
    assert.equal(
      listAttachments.response.parse(await (await t.call(`/api/mail/${full}/attachments`)).json())
        .attachments.length,
      31,
    );

    // A sent message no longer accepts copies.
    const sendable = await t.call("/api/mail/drafts", "POST", {
      requestId: crypto.randomUUID(),
      mailboxId: t.box.id,
      to: "someone@example.test",
      subject: "Sent",
      text: "Sent",
    });
    const sentId = ((await sendable.json()) as { message: { id: string } }).message.id;
    assert.equal(
      (await t.call(`/api/mail/${sentId}/send`, "POST", await sendInput(t, sentId))).status,
      200,
    );
    assert.equal((await t.call(`/api/mail/${sentId}/attachments/copy`, "POST", body)).status, 409);
  } finally {
    await t.dispose();
  }
});
