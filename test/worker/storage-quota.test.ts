import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { draftExpected } from "../support/draft.ts";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailAttachment, mailbox, mailOriginal } from "../../src/worker/db/schema/index.ts";
import { INBOUND_REFUSAL_REASONS, receiveInbound } from "../../src/worker/inbound.ts";
import { encodeFile } from "../../src/worker/attachments.ts";
import { SERVICE_POLICY } from "../../src/core/contracts/service-policy.ts";
import * as contracts from "../../src/core/contracts/mail.ts";
import { stageAgentDraft } from "../../src/core/contracts/agents.ts";
import {
  draftQuotaError,
  INBOUND_LIMITS,
  quotaRefusal,
  workspaceStorage,
} from "../../src/worker/storage-quota.ts";
import { sendInput } from "../support/send.ts";

const text = new TextEncoder();

async function setup() {
  const t = await createTestApp(),
    owner = await t.signUp("quota-owner@example.test", "Owner"),
    other = await t.signUp("quota-other@example.test", "Other"),
    db = createDb(t.env.DB);
  const listed = await t.request("/api/mailboxes", { cookie: owner.cookie });
  const ownerBox = contracts.listMailboxes.response.parse(await listed.json()).mailboxes[0]!;
  await t.request("/api/mailboxes", { cookie: other.cookie });
  const box = (await db.select().from(mailbox)).find((row) => row.id === ownerBox.id)!;
  assert.ok(box);
  async function deliver(id: string) {
    const bytes = text.encode(
      [
        "From: Sender <sender@external.example.test>",
        `To: ${box.address}`,
        `Subject: Quota ${id}`,
        `Message-ID: <${id}@external.example.test>`,
        "",
        "Body",
        "",
      ].join("\r\n"),
    );
    const rejected: string[] = [];
    const receipt = await receiveInbound(
      {
        from: "sender@external.example.test",
        to: box.address,
        rawSize: bytes.length,
        raw: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        headers: new Headers(),
        setReject(reason: string) {
          rejected.push(reason);
        },
        forward: async () => ({ messageId: "unused" }),
        reply: async () => ({ messageId: "unused" }),
      },
      t.env,
      { waitUntil() {} },
      { dispatchForwarding: false },
    );
    return { receipt, rejected };
  }
  /** Fills the owner's workspace with a ready file row; no bytes are needed. */
  async function fill(bytes: number) {
    const id = crypto.randomUUID();
    await db.insert(mailAttachment).values({
      id,
      organizationId: box.organizationId,
      objectKey: `attachments/${id}`,
      filename: "large.bin",
      type: "application/octet-stream",
      disposition: "attachment",
      size: bytes,
      sha256: "0".repeat(64),
      state: "ready",
      createdAt: Date.now(),
    });
  }
  const usage = async (cookie = owner.cookie) => {
    const response = await t.request("/api/storage", { cookie });
    assert.equal(response.status, 200);
    return contracts.workspaceStorage.response.parse(await response.json());
  };
  return { ...t, db, box, owner, other, deliver, fill, usage };
}

test("Storage usage counts the active workspace only", async () => {
  const t = await setup();
  try {
    assert.equal((await t.request("/api/storage")).status, 401);
    const empty = await t.usage();
    assert.equal(empty.quotaBytes, 15 * 1024 ** 3);
    const { receipt } = await t.deliver("counted");
    assert.ok(receipt);
    const used = await t.usage();
    assert.ok(used.usedBytes > empty.usedBytes);
    await t.fill(1000);
    assert.equal((await t.usage()).usedBytes, used.usedBytes + 1000);
    assert.equal((await t.usage(t.other.cookie)).usedBytes, 0);
  } finally {
    await t.dispose();
  }
});

test("A full workspace bounces new mail and refuses uploads but keeps exact redelivery", async () => {
  const t = await setup();
  try {
    const first = await t.deliver("before-full");
    assert.ok(first.receipt);
    await t.fill(SERVICE_POLICY.workspaceStorageBytes);
    const bounced = await t.deliver("after-full");
    assert.equal(bounced.receipt, null);
    assert.deepEqual(bounced.rejected, ["Mailbox is full."]);
    assert.equal((await t.db.select().from(mail)).length, 1);
    // The same delivery retried by the provider still returns its stored receipt.
    const again = await t.deliver("before-full");
    assert.equal(again.receipt?.mailId, first.receipt.mailId);

    const draft = await t.request("/api/mail/drafts", {
      cookie: t.owner.cookie,
      method: "POST",
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        mailboxId: t.box.id,
        to: "",
        cc: "",
        bcc: "",
        subject: "Draft",
      }),
    });
    assert.equal(draft.status, 201, await draft.clone().text());
    const { message } = (await draft.json()) as { message: { id: string } };
    const upload = await t.request(`/api/mail/${message.id}/attachments`, {
      cookie: t.owner.cookie,
      method: "POST",
      body: JSON.stringify({
        filename: "note.txt",
        type: "text/plain",
        content: encodeFile(text.encode("hello")),
      }),
    });
    assert.equal(upload.status, 413, await upload.clone().text());
    assert.match(
      ((await upload.json()) as { error: { message: string } }).error.message,
      /empty Trash/,
    );
  } finally {
    await t.dispose();
  }
});

test("Draft bodies use their UTF-8 growth budget and preserve saved text after a refusal", async () => {
  const t = await setup();
  try {
    const body = {
      mailboxId: t.box.id,
      to: "recipient@example.test",
      subject: "Kept draft",
      text: "é💾",
    };
    const bytes = text.encode(body.text).byteLength;
    await t.fill(SERVICE_POLICY.workspaceStorageBytes - bytes);
    const create = (value = body) =>
      t.request("/api/mail/drafts", {
        cookie: t.owner.cookie,
        method: "POST",
        body: JSON.stringify({ requestId: crypto.randomUUID(), ...value }),
      });
    const created = await create();
    assert.equal(created.status, 201);
    const saved = contracts.createDraft.response.parse(await created.json()).message;
    assert.equal((await t.usage()).usedBytes, SERVICE_POLICY.workspaceStorageBytes);
    const refused = await create({ ...body, text: "a" });
    assert.equal(refused.status, 413, await refused.clone().text());
    const edit = async (value: typeof body) =>
      t.request(`/api/mail/drafts/${saved.id}`, {
        cookie: t.owner.cookie,
        method: "PUT",
        body: JSON.stringify({ ...value, expected: await draftExpected(t, saved.id) }),
      });
    // Changing only headers remains possible at capacity, including before Send.
    assert.equal((await edit({ ...body, subject: "Reviewed subject" })).status, 200);
    const grown = await edit({ ...body, text: `${body.text}a` });
    assert.equal(grown.status, 413, await grown.clone().text());
    const read = await t.request(`/api/mail/${saved.id}`, { cookie: t.owner.cookie });
    const current = contracts.getMail.response.parse(await read.json()).message;
    assert.equal(current.text, body.text);
    assert.equal(current.subject, "Reviewed subject");
    assert.equal(current.sendRevision, saved.sendRevision + 1);
    const sent = await t.request(`/api/mail/${saved.id}/send`, {
      cookie: t.owner.cookie,
      method: "POST",
      body: JSON.stringify(await sendInput(t, saved.id)),
    });
    assert.equal(sent.status, 200, await sent.clone().text());
    assert.equal(contracts.sendDraft.response.parse(await sent.json()).attempt.state, "accepted");
    // Use another empty draft to verify shrinking when the workspace is already over quota.
    const empty = await create({ ...body, text: "" });
    assert.equal(empty.status, 201);
    const extra = contracts.createDraft.response.parse(await empty.json()).message;
    // The sent body remains immutable; seed one existing draft's text as prior stored data.
    await t.env.DB.prepare("UPDATE mail SET body=? WHERE id=?").bind(body.text, extra.id).run();
    const shortened = await t.request(`/api/mail/drafts/${extra.id}`, {
      cookie: t.owner.cookie,
      method: "PUT",
      body: JSON.stringify({ ...body, text: "", expected: await draftExpected(t, extra.id) }),
    });
    assert.equal(shortened.status, 200, await shortened.clone().text());
    assert.equal((await t.usage()).usedBytes, SERVICE_POLICY.workspaceStorageBytes);
    // The other workspace's independent budget and foreign-ID boundary still apply.
    assert.equal(
      (
        await t.request(`/api/mail/drafts/${saved.id}`, {
          cookie: t.other.cookie,
          method: "PUT",
          body: JSON.stringify({
            ...body,
            text: "other",
            expected: await draftExpected(t, saved.id),
          }),
        })
      ).status,
      404,
    );
  } finally {
    await t.dispose();
  }
});

test("concurrent human and agent draft creation cannot spend the same remaining bytes", async () => {
  const t = await setup();
  try {
    const body = {
      mailboxId: t.box.id,
      to: "recipient@example.test",
      subject: "Capacity race",
      text: "💾",
    };
    await t.fill(SERVICE_POLICY.workspaceStorageBytes - 4);
    const [human, agent] = await Promise.all([
      t.request("/api/mail/drafts", {
        cookie: t.owner.cookie,
        method: "POST",
        body: JSON.stringify({ requestId: crypto.randomUUID(), ...body }),
      }),
      t.request("/api/agent/drafts", {
        cookie: t.owner.cookie,
        method: "POST",
        body: JSON.stringify({ ...body, requestId: crypto.randomUUID() }),
      }),
    ]);
    assert.ok(human.status === 201 || human.status === 413, await human.clone().text());
    assert.equal(agent.status, human.status === 201 ? 413 : 200, await agent.clone().text());
    assert.equal((await t.db.select().from(mail)).length, 1);
    assert.equal((await t.usage()).usedBytes, SERVICE_POLICY.workspaceStorageBytes);
  } finally {
    await t.dispose();
  }
});

test("agent quota refusals roll back receipts while exact retries remain recoverable at capacity", async () => {
  const t = await setup();
  try {
    const body = {
      requestId: crypto.randomUUID(),
      mailboxId: t.box.id,
      subject: "Agent draft",
      text: "é",
    };
    const stage = (input: unknown = body) =>
      t.request("/api/agent/drafts", {
        cookie: t.owner.cookie,
        method: "POST",
        body: JSON.stringify(input),
      });
    const first = await stage();
    assert.equal(first.status, 200);
    const receipt = stageAgentDraft.response.parse(await first.json());
    await t.fill(SERVICE_POLICY.workspaceStorageBytes - 2);
    assert.deepEqual(await (await stage()).json(), receipt);
    const requestId = crypto.randomUUID();
    const refused = await stage({ ...body, requestId });
    assert.equal(refused.status, 413, await refused.clone().text());
    assert.equal(
      (await t.request(`/api/agent/draft-operations/${requestId}`, { cookie: t.owner.cookie }))
        .status,
      404,
    );
    const editId = crypto.randomUUID();
    const edited = await t.request(`/api/agent/drafts/${receipt.operation.id}`, {
      cookie: t.owner.cookie,
      method: "PUT",
      body: JSON.stringify({ ...body, requestId: editId, expectedRevision: 0, text: "éé" }),
    });
    assert.equal(edited.status, 413, await edited.clone().text());
    assert.equal(
      (await t.request(`/api/agent/draft-operations/${editId}`, { cookie: t.owner.cookie })).status,
      404,
    );
    const saved = (await t.db.select().from(mail))[0]!;
    assert.equal(saved.text, body.text);
    assert.equal(saved.sendRevision, 0);
  } finally {
    await t.dispose();
  }
});

test("quota error translation recognizes only the exact D1 admission constraint", () => {
  const cause = new Error(
    "D1_ERROR: NOT NULL constraint failed: mail.body: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_NOTNULL)",
  );
  assert.equal(draftQuotaError(new Error("Failed query", { cause }))?.status, 413);
  assert.equal(
    draftQuotaError(new Error(`Unknown SQL outcome; body contained ${cause.message}`)),
    null,
  );
  assert.equal(
    draftQuotaError(
      new Error(
        "D1_ERROR: NOT NULL constraint failed: agent_draft_operation.intent: SQLITE_CONSTRAINT",
      ),
    ),
    null,
  );
});

test("concurrent Drive and draft file reservations cannot spend the same remaining bytes", async () => {
  const t = await setup();
  try {
    const bytes = text.encode("eight by"),
      digest = createHash("sha256").update(bytes).digest("hex");
    const declare = (path: string, extra: object = {}) =>
      t.request(path, {
        cookie: t.owner.cookie,
        method: "POST",
        body: JSON.stringify({
          space: "personal",
          parentId: null,
          requestId: crypto.randomUUID(),
          name: "race.txt",
          type: "text/plain",
          size: bytes.length,
          sha256: digest,
          ...extra,
        }),
      });
    const room = async (bytesLeft: number) =>
      t.fill(SERVICE_POLICY.workspaceStorageBytes - (await t.usage()).usedBytes - bytesLeft);
    const oneAdmitted = async (responses: Response[], admitted: number) => {
      const statuses = responses.map((response) => response.status).sort();
      assert.deepEqual(statuses, [admitted, 413], statuses.join());
      assert.ok((await t.usage()).usedBytes <= SERVICE_POLICY.workspaceStorageBytes);
    };
    // New Drive files: room for one 8-byte reservation, not two.
    await room(12);
    await oneAdmitted(
      await Promise.all([declare("/api/drive/files"), declare("/api/drive/files")]),
      201,
    );
    // New versions of an existing file.
    const [created] = (
      await t.env.DB.prepare("SELECT id FROM drive_item WHERE state='pending'").all<{
        id: string;
      }>()
    ).results;
    await t.env.DB.prepare("UPDATE drive_item SET state='ready' WHERE id=?")
      .bind(created!.id)
      .run();
    await t.env.DB.prepare("UPDATE drive_version SET state='ready'").run();
    await room(12);
    const version = `/api/drive/items/${created!.id}/versions`;
    await oneAdmitted(await Promise.all([declare(version), declare(version)]), 201);
    // Draft attachments.
    const draft = await t.request("/api/mail/drafts", {
      cookie: t.owner.cookie,
      method: "POST",
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        mailboxId: t.box.id,
        to: "",
        cc: "",
        bcc: "",
        subject: "Race",
      }),
    });
    assert.equal(draft.status, 201, await draft.clone().text());
    const { message } = (await draft.json()) as { message: { id: string } };
    await room(12);
    const attach = () =>
      t.request(`/api/mail/${message.id}/attachments`, {
        cookie: t.owner.cookie,
        method: "POST",
        body: JSON.stringify({
          filename: "race.txt",
          type: "text/plain",
          content: encodeFile(bytes),
        }),
      });
    await oneAdmitted(await Promise.all([attach(), attach()]), 201);
  } finally {
    await t.dispose();
  }
});

test("file quota refusals translate only their own size column", () => {
  const failed = (column: string) =>
    new Error("Failed query", {
      cause: new Error(
        `D1_ERROR: NOT NULL constraint failed: ${column}: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_NOTNULL)`,
      ),
    });
  assert.equal(quotaRefusal(failed("drive_version.size"), "drive_version.size")?.status, 413);
  assert.equal(quotaRefusal(failed("mail_attachment.size"), "mail_attachment.size")?.status, 413);
  assert.equal(quotaRefusal(failed("drive_version.sha256"), "drive_version.size"), null);
  assert.equal(quotaRefusal(failed("drive_versionXsize"), "drive_version.size"), null);
});

/** Delivers one message with a chosen sender and an optional base64 file. */
async function deliverFrom(
  t: Awaited<ReturnType<typeof setup>>,
  options: { from: string; envelope?: string; file?: Uint8Array },
) {
  const id = crypto.randomUUID();
  const lines = [
    `From: Sender <${options.from}>`,
    `To: ${t.box.address}`,
    `Subject: Flood ${id}`,
    `Message-ID: <${id}@flood.example.test>`,
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="files"',
    "",
    "--files",
    "Content-Type: text/plain; charset=utf-8",
    "",
    "Body",
  ];
  if (options.file)
    lines.push(
      "--files",
      "Content-Type: application/octet-stream",
      'Content-Disposition: attachment; filename="big.bin"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(options.file).toString("base64").replace(/.{76}/g, "$&\r\n"),
    );
  lines.push("--files--", "");
  const bytes = text.encode(lines.join("\r\n"));
  const rejected: string[] = [];
  const receipt = await receiveInbound(
    {
      from: options.envelope ?? options.from,
      to: t.box.address,
      rawSize: bytes.length,
      raw: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      headers: new Headers(),
      setReject(reason: string) {
        rejected.push(reason);
      },
      forward: async () => ({ messageId: "unused" }),
      reply: async () => ({ messageId: "unused" }),
    },
    t.env,
    { waitUntil() {} },
    { dispatchForwarding: false },
  );
  return { receipt, rejected, raw: bytes.length };
}

/** Records earlier inbound mail of a given stored size without storing its bytes. */
async function arrived(
  t: Awaited<ReturnType<typeof setup>>,
  sender: string,
  bytes: number,
  options: { envelope?: string; at?: number } = {},
) {
  const id = crypto.randomUUID();
  await t.db.insert(mail).values({
    id,
    organizationId: t.box.organizationId,
    mailboxId: t.box.id,
    from: sender,
    to: t.box.address,
    envelopeFrom: options.envelope ?? sender,
    subject: "Earlier",
    text: "",
    source: "inbound",
    receivedAt: new Date(options.at ?? Date.now()).toISOString(),
  });
  if (bytes)
    await t.db.insert(mailAttachment).values({
      id: crypto.randomUUID(),
      organizationId: t.box.organizationId,
      mailId: id,
      objectKey: `attachments/${id}`,
      filename: "earlier.bin",
      type: "application/octet-stream",
      disposition: "attachment",
      size: bytes,
      sha256: "0".repeat(64),
      state: "ready",
      createdAt: Date.now(),
    });
}

test("inbound admission charges the original plus decoded files before storing anything", async () => {
  const t = await setup();
  try {
    const file = new Uint8Array(256 * 1024).fill(7);
    const { usedBytes } = await workspaceStorage(t.env, t.box.organizationId);
    // Room for the raw message but not for its decoded file as well.
    const probe = await deliverFrom(t, { from: "probe@files.example.test", file });
    assert.ok(probe.receipt);
    const after = (await workspaceStorage(t.env, t.box.organizationId)).usedBytes;
    const stored = after - usedBytes;
    assert.ok(stored >= probe.raw + file.byteLength, "the file is stored besides the original");
    await t.fill(SERVICE_POLICY.workspaceStorageBytes - after - probe.raw - file.byteLength / 2);
    const refused = await deliverFrom(t, { from: "next@files.example.test", file });
    assert.equal(refused.receipt, null);
    assert.deepEqual(refused.rejected, [INBOUND_REFUSAL_REASONS.full]);
    assert.equal((await t.db.select().from(mail)).length, 1);
    assert.equal((await t.db.select().from(mailOriginal)).length, 1);
  } finally {
    await t.dispose();
  }
});

test("one sender, one sender domain or one busy day cannot fill a workspace", async () => {
  const t = await setup();
  try {
    const MIB = 1024 ** 2;
    const senderRefusal = [INBOUND_REFUSAL_REASONS.sender_limit];
    // Earlier than the rolling day: not counted.
    await arrived(t, "flood@attacker.example.test", 300 * MIB, { at: Date.now() - 25 * 3600_000 });
    assert.ok((await deliverFrom(t, { from: "flood@attacker.example.test" })).receipt);
    await arrived(t, "flood@attacker.example.test", INBOUND_LIMITS.senderBytes - 100);
    const flood = await deliverFrom(t, { from: "flood@attacker.example.test" });
    assert.deepEqual(flood.rejected, senderRefusal);
    // The envelope sender counts too, whatever the From header says.
    const disguised = await deliverFrom(t, {
      from: "new-name@elsewhere.example.test",
      envelope: "FLOOD@attacker.example.test",
    });
    assert.deepEqual(disguised.rejected, senderRefusal);
    // Another address on the same domain shares the domain budget.
    assert.ok((await deliverFrom(t, { from: "second@attacker.example.test" })).receipt);
    await arrived(
      t,
      "third@attacker.example.test",
      INBOUND_LIMITS.domainBytes - INBOUND_LIMITS.senderBytes,
    );
    const sameDomain = await deliverFrom(t, { from: "fourth@attacker.example.test" });
    assert.deepEqual(sameDomain.rejected, senderRefusal);
    // Unrelated senders still arrive until the workspace's daily budget is spent.
    assert.ok((await deliverFrom(t, { from: "friend@friendly.example.test" })).receipt);
    await arrived(t, "a@one.example.test", 300 * MIB);
    await arrived(t, "b@two.example.test", 300 * MIB);
    const busy = await deliverFrom(t, { from: "friend@friendly.example.test" });
    assert.deepEqual(busy.rejected, [INBOUND_REFUSAL_REASONS.workspace_limit]);
  } finally {
    await t.dispose();
  }
});

test("a sender's message count per day is capped", async () => {
  const t = await setup();
  try {
    const insert = t.env.DB.prepare(
      `INSERT INTO mail (id, organization_id, mailbox_id, sender, recipient, envelope_from, subject, body, received_at, source)
       VALUES (?, ?, ?, 'chatty@many.example.test', ?, NULL, 'Earlier', '', ?, 'inbound')`,
    );
    const now = new Date().toISOString();
    const rows = Array.from({ length: INBOUND_LIMITS.senderMessages - 1 }, () =>
      insert.bind(crypto.randomUUID(), t.box.organizationId, t.box.id, t.box.address, now),
    );
    for (let i = 0; i < rows.length; i += 100) await t.env.DB.batch(rows.slice(i, i + 100));
    assert.ok((await deliverFrom(t, { from: "chatty@many.example.test" })).receipt);
    const refused = await deliverFrom(t, { from: "Chatty@many.example.test" });
    assert.deepEqual(refused.rejected, [INBOUND_REFUSAL_REASONS.sender_limit]);
    assert.ok((await deliverFrom(t, { from: "quiet@other.example.test" })).receipt);
  } finally {
    await t.dispose();
  }
});
