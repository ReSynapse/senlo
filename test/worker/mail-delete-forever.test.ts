import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  agentDraftOperation,
  calendarEvent,
  forwardDelivery,
  mail,
  mailAttachment,
  mailbox,
  mailOriginal,
  mailSendAttempt,
  member,
} from "../../src/worker/db/schema/index.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import * as contracts from "../../src/core/contracts/mail.ts";
import { purgeRetiredObjects } from "../../src/worker/object-purge.ts";
import { afterPurgeDelay, retiredAt } from "../support/object-purge.ts";
import { journalEntries, outboxCount } from "../support/erasure-journal.ts";

const text = new TextEncoder();
function raw(address: string, id: string) {
  return text.encode(
    [
      "From: Sender <sender@external.example.test>",
      `To: ${address}`,
      `Subject: Private ${id}`,
      `Message-ID: <${id}@external.example.test>`,
      "Date: Mon, 1 Jan 2024 09:30:00 +0000",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="files"',
      "",
      "--files",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Private body",
      "--files",
      "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="private.bin"',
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
    owner = await t.signUp("delete-owner@example.test", "Owner"),
    other = await t.signUp("delete-other@example.test", "Other"),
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
  const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const trash = async (id: string) =>
    assert.equal((await call(`/api/mail/${id}`, "PATCH", { folder: "trash" })).status, 200);
  return { ...t, db, box, owner, other, deliver, call, trash };
}

test("Delete forever removes a Trash message, its files, inbound original and dependent content", async () => {
  const t = await setup();
  try {
    const id = await t.deliver("forever");
    const [files, [original]] = await Promise.all([
      t.db.select().from(mailAttachment).where(eq(mailAttachment.mailId, id)),
      t.db.select().from(mailOriginal).where(eq(mailOriginal.mailId, id)),
    ]);
    assert.equal(files.length, 1);
    assert.ok(original);
    assert.ok(await t.env.MAIL_FILES!.get(files[0]!.objectKey));
    // Only Trash messages can be deleted forever.
    const outside = await t.call(`/api/mail/${id}`, "DELETE");
    assert.equal(outside.status, 409);
    await t.trash(id);
    // Another workspace's member cannot see or delete it.
    assert.equal(
      (await t.call(`/api/mail/${id}`, "DELETE", undefined, t.other.cookie)).status,
      404,
    );
    assert.equal((await t.request(`/api/mail/${id}`, { method: "DELETE" })).status, 401);
    // Refused deletions write no journal entry.
    assert.deepEqual(await journalEntries(t.env), []);
    assert.equal(await outboxCount(t.env), 0);
    const eventId = crypto.randomUUID();
    await t.db.insert(calendarEvent).values({
      id: eventId,
      organizationId: t.box.organizationId,
      title: "Linked",
      start: "2024-01-02T09:00:00.000Z",
      end: "2024-01-02T10:00:00.000Z",
      timezone: "UTC",
      sourceMailId: id,
    });
    const [ownerRow] = await t.db.select().from(mailbox).where(eq(mailbox.id, t.box.id));
    const intent = JSON.stringify({ draft: { subject: "Private agent choice" } });
    await t.db.insert(agentDraftOperation).values({
      id: crypto.randomUUID(),
      userId: ownerRow!.userId!,
      organizationId: t.box.organizationId,
      clientKey: "webmcp",
      requestId: crypto.randomUUID(),
      kind: "create",
      intent,
      mailId: id,
      appliedRevision: 0,
      createdAt: Date.now(),
    });
    for (let i = 0; i < 50; i++)
      await t.db.insert(agentDraftOperation).values({
        id: crypto.randomUUID(),
        userId: ownerRow!.userId!,
        organizationId: t.box.organizationId,
        clientKey: "webmcp",
        requestId: crypto.randomUUID(),
        kind: "edit",
        intent,
        mailId: id,
        appliedRevision: i + 1,
        createdAt: Date.now(),
      });
    const attemptId = crypto.randomUUID();
    await t.db.insert(mailSendAttempt).values({
      id: attemptId,
      organizationId: t.box.organizationId,
      mailId: id,
      mailboxId: t.box.id,
      origin: "live",
      state: "accepted",
      createdAt: Date.now(),
      updatedAt: Date.now(),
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
    });

    const partial = await t.call(`/api/mail/${id}`, "DELETE");
    assert.deepEqual(await partial.json(), { deleted: false, more: true });
    assert.equal((await t.call(`/api/mail/${id}`)).status, 200);
    assert.ok(await t.env.MAIL_FILES!.get(files[0]!.objectKey));
    assert.ok(await t.env.MAIL_FILES!.get(original.objectKey));
    assert.equal(
      (await t.db.select().from(mailAttachment).where(eq(mailAttachment.id, files[0]!.id)))[0]!
        .state,
      "ready",
    );
    assert.equal(
      (await t.db.select().from(mailOriginal).where(eq(mailOriginal.id, original.id))).length,
      1,
    );
    assert.equal(
      (await t.db.select().from(calendarEvent).where(eq(calendarEvent.id, eventId)))[0]!
        .sourceMailId,
      id,
    );
    assert.equal(
      (await t.db.select().from(mailSendAttempt).where(eq(mailSendAttempt.id, attemptId)))[0]!
        .snapshot.to,
      "private@example.test",
    );
    const deleted = await t.call(`/api/mail/${id}`, "DELETE");
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.deepEqual(contracts.deleteMailForever.response.parse(await deleted.json()), {
      deleted: true,
      more: false,
    });
    assert.equal((await t.call(`/api/mail/${id}`)).status, 404);
    assert.equal((await t.db.select().from(mail).where(eq(mail.id, id))).length, 0);
    // One identifier-only journal entry outside D1 (ADR 0157).
    const [entry, ...others] = await journalEntries(t.env);
    assert.deepEqual(others, []);
    assert.deepEqual(
      { ...entry, id: undefined, committedAt: undefined },
      {
        v: 1,
        id: undefined,
        kind: "mail_deleted",
        userId: null,
        organizationId: t.box.organizationId,
        subjects: [id],
        committedAt: undefined,
      },
    );
    assert.equal(await outboxCount(t.env), 0);
    assert.equal(
      (await t.db.select().from(mailAttachment).where(eq(mailAttachment.id, files[0]!.id))).length,
      0,
    );
    // Bytes are retired with the deletion, not deleted (ADR 0157).
    assert.ok(await t.env.MAIL_FILES!.head(files[0]!.objectKey));
    assert.notEqual(await retiredAt(t.env, files[0]!.objectKey), null);
    assert.equal(
      (await t.db.select().from(mailOriginal).where(eq(mailOriginal.id, original.id))).length,
      0,
    );
    assert.notEqual(await retiredAt(t.env, original.objectKey), null);
    // Purge waits the full delay, then deletes both.
    assert.deepEqual(await purgeRetiredObjects(t.env, Date.now() + 30 * 24 * 60 * 60 * 1000), {
      purged: 0,
      kept: 0,
    });
    assert.ok(await t.env.MAIL_FILES!.head(original.objectKey));
    assert.equal((await purgeRetiredObjects(t.env, afterPurgeDelay())).purged, 2);
    assert.equal(await t.env.MAIL_FILES!.head(files[0]!.objectKey), null);
    assert.equal(await t.env.MAIL_FILES!.head(original.objectKey), null);
    const [event] = await t.db.select().from(calendarEvent).where(eq(calendarEvent.id, eventId));
    assert.equal(event!.sourceMailId, null);
    const [operation] = await t.db.select().from(agentDraftOperation);
    assert.match(operation!.intent, /^expired-v1:[a-f0-9]{64}$/);
    assert.equal(operation!.mailId, id);
    const [attempt] = await t.db
      .select()
      .from(mailSendAttempt)
      .where(eq(mailSendAttempt.id, attemptId));
    // The send journal remains for quotas/receipts without recipients or subject.
    assert.equal(attempt!.mailId, null);
    assert.equal(attempt!.snapshot.to, "");
    assert.equal(attempt!.snapshot.subject, "");
    assert.equal(attempt!.snapshot.payloadHash, "a".repeat(64));
    assert.equal((await t.call(`/api/mail/${id}`, "DELETE")).status, 404);
  } finally {
    await t.dispose();
  }
});

test("Delete forever refuses unsettled delivery, held forwarding and reply drafts; Empty trash keeps them", async () => {
  const t = await setup();
  try {
    const plain = await t.deliver("plain"),
      held = await t.deliver("held"),
      parent = await t.deliver("parent");
    for (const id of [plain, held, parent]) await t.trash(id);
    const sending = crypto.randomUUID();
    await t.db.insert(mail).values({
      id: sending,
      organizationId: t.box.organizationId,
      mailboxId: t.box.id,
      from: t.box.address,
      to: "someone@example.test",
      subject: "In flight",
      text: "Body",
      folder: "trash",
      originFolder: "drafts",
      deliveryState: "uncertain",
      receivedAt: new Date().toISOString(),
    });
    await t.db.insert(forwardDelivery).values({
      id: crypto.randomUUID(),
      organizationId: t.box.organizationId,
      mailId: held,
      mailboxId: t.box.id,
      destinationRevision: 0,
      addressSnapshot: "dest@example.test",
      envelopeFrom: "sender@external.example.test",
      matchingRules: [],
      state: "held",
      nextAttemptAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const draft = crypto.randomUUID();
    await t.db.insert(mail).values({
      id: draft,
      organizationId: t.box.organizationId,
      mailboxId: t.box.id,
      from: t.box.address,
      to: "sender@external.example.test",
      subject: "Re: parent",
      text: "Draft",
      folder: "drafts",
      originFolder: "drafts",
      replyToId: parent,
      receivedAt: new Date().toISOString(),
    });
    for (const [id, message] of [
      [sending, /Resolve delivery/],
      [held, /Forwarding is still in progress/],
      [parent, /draft replies/],
    ] as const) {
      const refused = await t.call(`/api/mail/${id}`, "DELETE");
      assert.equal(refused.status, 409);
      assert.match(
        ((await refused.json()) as { error: { message: string } }).error.message,
        message,
      );
    }
    const emptied = await t.call("/api/mail/trash/empty", "POST", {
      workspaceId: t.box.organizationId,
    });
    assert.equal(emptied.status, 200, await emptied.clone().text());
    assert.deepEqual(contracts.emptyTrash.response.parse(await emptied.json()), {
      deleted: 1,
      kept: 3,
      more: false,
    });
    const remaining = await t.db.select({ id: mail.id }).from(mail).where(eq(mail.folder, "trash"));
    assert.deepEqual(new Set(remaining.map((row) => row.id)), new Set([sending, held, parent]));
    // Another workspace's Empty trash cannot reach these messages.
    const foreign = await t.call(
      "/api/mail/trash/empty",
      "POST",
      { workspaceId: t.box.organizationId },
      t.other.cookie,
    );
    assert.equal(foreign.status, 409);
    assert.match(await foreign.text(), /Workspace changed/);
    await t.db.delete(mail).where(eq(mail.id, draft));
    assert.equal((await t.call(`/api/mail/${parent}`, "DELETE")).status, 200);
  } finally {
    await t.dispose();
  }
});

test("plain members can trash and restore shared mail but only owners and admins erase it", async () => {
  const t = await setup();
  try {
    const id = await t.deliver("member-erasure");
    const role = (value: string) =>
      t.db
        .update(member)
        .set({ role: value })
        .where(eq(member.organizationId, t.box.organizationId));
    await role("member");
    await t.trash(id);
    assert.equal((await t.call(`/api/mail/${id}/restore`, "POST", {})).status, 200);
    await t.trash(id);
    for (const response of [
      await t.call(`/api/mail/${id}`, "DELETE"),
      await t.call("/api/mail/trash/empty", "POST", { workspaceId: t.box.organizationId }),
      await t.call("/api/mail/spam/empty", "POST", { workspaceId: t.box.organizationId }),
    ]) {
      assert.equal(response.status, 403);
      const body = (await response.json()) as { error: { message: string } };
      assert.equal(body.error.message, "Only owners and admins can do this.");
    }
    // Refused erasure keeps the message and writes no journal entry.
    const [kept] = await t.db.select().from(mail).where(eq(mail.id, id));
    assert.equal(kept?.folder, "trash");
    assert.deepEqual(await journalEntries(t.env), []);
    await role("admin");
    const erased = await t.call(`/api/mail/${id}`, "DELETE");
    assert.equal(erased.status, 200, await erased.clone().text());
    assert.deepEqual(await t.db.select().from(mail).where(eq(mail.id, id)), []);
  } finally {
    await t.dispose();
  }
});

test("Empty trash deletes a page in one guarded batch, keeps blocked mail and journals each message", async () => {
  const t = await setup();
  try {
    const delivered = [await t.deliver("page-a"), await t.deliver("page-b")];
    for (const id of delivered) await t.trash(id);
    await t.env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30)
       INSERT INTO mail(id, organization_id, mailbox_id, sender, recipient, subject, body, folder, received_at)
       SELECT printf('page-%02d', i), ?1, ?2, 'sender@example.test', ?3, 'Old', 'body', 'trash',
         printf('2020-01-01T00:00:%02d.000Z', i) FROM n`,
    )
      .bind(t.box.organizationId, t.box.id, t.box.address)
      .run();
    // An unsent reply draft keeps one older message in Trash.
    await t.db.insert(mail).values({
      id: crypto.randomUUID(),
      organizationId: t.box.organizationId,
      mailboxId: t.box.id,
      from: t.box.address,
      to: "sender@example.test",
      subject: "Re: Old",
      text: "Draft",
      folder: "drafts",
      originFolder: "drafts",
      replyToId: "page-03",
      receivedAt: new Date().toISOString(),
    });
    const raw = t.env.DB;
    const batches: number[] = [];
    t.env.DB = new Proxy(raw, {
      get(target, property) {
        if (property === "batch")
          return (statements: D1PreparedStatement[]) => {
            batches.push(statements.length);
            return target.batch(statements);
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const empty = async () => {
      const response = await t.call("/api/mail/trash/empty", "POST", {
        workspaceId: t.box.organizationId,
      });
      assert.equal(response.status, 200, await response.clone().text());
      return contracts.emptyTrash.response.parse(await response.json());
    };
    // The 25 oldest settled messages, oldest first; page-03 is not eligible.
    assert.deepEqual(await empty(), { deleted: 25, kept: 1, more: true });
    assert.equal(batches.length, 1, "the whole page is one guarded batch");
    assert.deepEqual(await empty(), { deleted: 6, kept: 1, more: false });
    t.env.DB = raw;
    const left = await t.db.select({ id: mail.id }).from(mail).where(eq(mail.folder, "trash"));
    assert.deepEqual(
      left.map((row) => row.id),
      ["page-03"],
    );
    // Each deleted message has its own identifier-only journal entry.
    const entries = await journalEntries(t.env);
    assert.equal(entries.length, 31);
    assert.ok(
      entries.every((entry) => entry.kind === "mail_deleted" && entry.subjects.length === 1),
    );
    assert.equal(new Set(entries.flatMap((entry) => entry.subjects)).size, 31);
    assert.equal(await outboxCount(t.env), 0);
    // Delivered files are retired and their rows removed after commit.
    const files = await t.db.select().from(mailAttachment);
    assert.equal(files.length, 0);
    const originals = await t.db.select().from(mailOriginal);
    assert.equal(originals.length, 0);
  } finally {
    await t.dispose();
  }
});

test("Empty spam deletes only settled Spam mail with its files, journals each message and keeps Trash and Inbox", async () => {
  const t = await setup();
  try {
    const junk = await t.deliver("junk"),
      held = await t.deliver("spam-held"),
      trashed = await t.deliver("trashed"),
      kept = await t.deliver("kept");
    await t.db.update(mail).set({ folder: "spam" }).where(eq(mail.id, junk));
    await t.db.update(mail).set({ folder: "spam" }).where(eq(mail.id, held));
    await t.trash(trashed);
    await t.db.insert(forwardDelivery).values({
      id: crypto.randomUUID(),
      organizationId: t.box.organizationId,
      mailId: held,
      mailboxId: t.box.id,
      destinationRevision: 0,
      addressSnapshot: "dest@example.test",
      envelopeFrom: "sender@external.example.test",
      matchingRules: [],
      state: "held",
      nextAttemptAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const [file] = await t.db.select().from(mailAttachment).where(eq(mailAttachment.mailId, junk));
    assert.ok(file);
    // Signed out, and a reviewed workspace that is not the session's, are refused.
    assert.equal(
      (
        await t.request("/api/mail/spam/empty", {
          method: "POST",
          body: JSON.stringify({ workspaceId: t.box.organizationId }),
        })
      ).status,
      401,
    );
    const foreign = await t.call(
      "/api/mail/spam/empty",
      "POST",
      { workspaceId: t.box.organizationId },
      t.other.cookie,
    );
    assert.equal(foreign.status, 409);
    assert.match(await foreign.text(), /Reopen Spam/);
    assert.equal((await t.call("/api/mail/spam/empty", "POST", {})).status, 422);
    assert.deepEqual(await journalEntries(t.env), []);

    const emptied = await t.call("/api/mail/spam/empty", "POST", {
      workspaceId: t.box.organizationId,
    });
    assert.equal(emptied.status, 200, await emptied.clone().text());
    assert.deepEqual(contracts.emptySpam.response.parse(await emptied.json()), {
      deleted: 1,
      kept: 1,
      more: false,
    });
    const left = await t.db.select({ id: mail.id, folder: mail.folder }).from(mail);
    assert.deepEqual(
      new Map(left.map((row) => [row.id, row.folder])),
      new Map([
        [held, "spam"],
        [trashed, "trash"],
        [kept, "inbox"],
      ]),
    );
    const [entry, ...others] = await journalEntries(t.env);
    assert.deepEqual(others, []);
    assert.equal(entry?.kind, "mail_deleted");
    assert.deepEqual(entry?.subjects, [junk]);
    const [gone] = await t.db.select().from(mailAttachment).where(eq(mailAttachment.id, file.id));
    assert.ok(!gone || gone.state === "deleted");
  } finally {
    await t.dispose();
  }
});
