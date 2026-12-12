import { sendInput } from "../support/send.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createOTP } from "@better-auth/utils/otp";
import { base32 } from "@better-auth/utils/base32";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { enrollFixtureAccountProtection } from "../support/account-protection.ts";
import { initializeAccountSecurityEnvironment } from "../../src/worker/account-security.ts";
import {
  ATTACHMENT_METADATA_HEADER,
  MAX_ATTACHMENT_BYTES,
  MAX_EMAIL_BYTES,
  readAttachment,
  listAttachments,
} from "../../src/core/contracts/attachments.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailAttachment, organization } from "../../src/worker/db/schema/index.ts";
import { sweepAttachments } from "../../src/worker/attachments.ts";
import { MAX_INBOUND_MESSAGE_BYTES, receiveEmail } from "../../src/worker/inbound.ts";
import { sweepInboundOriginals } from "../../src/worker/inbound-originals.ts";
import { workspaceObject } from "../../src/worker/object-encryption.ts";
import { assertRetiredThenPurged } from "../support/object-purge.ts";

const proposalBytes = Uint8Array.from(Buffer.from("A proposal.\n"));
const file = {
  filename: "proposal.txt",
  type: "text/plain",
  content: Buffer.from(proposalBytes).toString("base64"),
};
async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp("files-owner@example.test");
  const foreign = await t.signUp("files-foreign@example.test");
  const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
    mailboxes: { id: string; address: string }[];
  };
  const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const draft = (await (
    await call("/api/mail/drafts", "POST", {
      requestId: crypto.randomUUID(),
      mailboxId: boxes.mailboxes[0]!.id,
      to: "recipient@example.test",
      subject: "Files",
      text: "Here is the file.",
    })
  ).json()) as { message: { id: string } };
  return {
    ...t,
    owner,
    foreign,
    call,
    boxes,
    id: draft.message.id,
    path: `/api/mail/${draft.message.id}/attachments`,
  };
}
function wrapBucket(
  bucket: R2Bucket,
  override: Partial<Pick<R2Bucket, "get" | "put" | "delete">>,
): R2Bucket {
  return new Proxy(bucket, {
    get(target, key) {
      if (key in override) return Reflect.get(override, key);
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("private draft files round-trip, strip storage fields, send once and reject other workspaces", async () => {
  const t = await setup();
  try {
    assert.equal((await t.request(t.path)).status, 401);
    const uploaded = await t.call(t.path, "POST", file);
    assert.equal(uploaded.status, 201);
    const { attachment } = (await uploaded.json()) as { attachment: { id: string; size: number } };
    assert.equal(attachment.size, 12);
    assert.ok(!JSON.stringify(attachment).includes("objectKey"));
    const result = readAttachment.response.parse(
      await (await t.call(`${t.path}/${attachment.id}`)).json(),
    );
    assert.equal(result.content, file.content);
    for (const [path, method, body] of [
      [t.path, "GET", undefined],
      [t.path, "POST", file],
      [`${t.path}/${attachment.id}`, "GET", undefined],
      [`${t.path}/${attachment.id}`, "DELETE", undefined],
    ] as const) {
      assert.equal((await t.call(path, method, body, t.foreign.cookie)).status, 404);
    }
    const sends = await Promise.all([
      t.call(`/api/mail/${t.id}/send`, "POST", await sendInput(t, t.id)),
      t.call(`/api/mail/${t.id}/send`, "POST", await sendInput(t, t.id)),
    ]);
    assert.deepEqual(sends.map((response) => response.status).sort(), [200, 409]);
    assert.deepEqual(
      t.outbox.findLast((message) => message.template === "user-message")?.attachments,
      [{ ...file, content: proposalBytes.buffer, disposition: "attachment" }],
    );
    assert.equal((await t.call(t.path, "POST", file)).status, 409);
    assert.equal((await t.call(`${t.path}/${attachment.id}`, "DELETE")).status, 409);
    assert.equal(
      readAttachment.response.parse(await (await t.call(`${t.path}/${attachment.id}`)).json())
        .content,
      file.content,
    );
  } finally {
    await t.dispose();
  }
});

test("a retried upload ID returns its committed file once, even after the draft is sent", async () => {
  const t = await setup();
  try {
    const retried = { ...file, uploadId: crypto.randomUUID() };
    const first = await t.call(t.path, "POST", retried);
    assert.equal(first.status, 201);
    const { attachment } = (await first.json()) as { attachment: { id: string } };
    const concurrent = await Promise.all([
      t.call(t.path, "POST", retried),
      t.call(t.path, "POST", retried),
    ]);
    for (const response of concurrent) {
      assert.equal(response.status, 201);
      assert.equal(
        ((await response.json()) as { attachment: { id: string } }).attachment.id,
        attachment.id,
      );
    }
    const [draft] = await createDb(t.env.DB).select().from(mail).where(eq(mail.id, t.id));
    assert.equal(draft!.attachmentRevision, 1);
    assert.equal(
      listAttachments.response.parse(await (await t.call(t.path)).json()).attachments.length,
      1,
    );
    assert.equal(
      (
        await t.call(t.path, "POST", {
          ...retried,
          content: Buffer.from("Other").toString("base64"),
        })
      ).status,
      409,
    );
    assert.equal(
      (await t.call(`/api/mail/${t.id}/send`, "POST", await sendInput(t, t.id))).status,
      200,
    );
    const replay = await t.call(t.path, "POST", retried);
    assert.equal(replay.status, 201);
    assert.equal(
      ((await replay.json()) as { attachment: { id: string } }).attachment.id,
      attachment.id,
    );
    assert.equal(
      (await t.call(t.path, "POST", { ...file, uploadId: crypto.randomUUID() })).status,
      409,
    );
    assert.equal(
      t.outbox.findLast((message) => message.template === "user-message")?.attachments?.length,
      1,
    );
  } finally {
    await t.dispose();
  }
});

test("overlapping pending upload retries change revisions once, including after human send", async (context) => {
  for (const sendBeforeRetrySettles of [true]) {
    await context.test(
      sendBeforeRetrySettles ? "loser settles after send" : "loser settles on idle draft",
      { timeout: 60_000 },
      async () => {
        const t = await setup();
        const firstEntered = latch(),
          retryEntered = latch(),
          releaseFirst = latch(),
          releaseRetry = latch();
        let first: Promise<Response> | undefined, retry: Promise<Response> | undefined;
        try {
          let cookie = await t.verifyEmail("files-owner@example.test", t.owner.cookie);
          t.env.APP_ENV = "staging";
          cookie = await enrollFixtureAccountProtection(t, cookie, "correct-horse-battery");
          let sends = 0;
          t.env.EMAIL = {
            send: async () => {
              sends++;
              return { messageId: "accepted-overlap@provider.example.test" };
            },
          };
          const bucket = t.env.MAIL_FILES!;
          let puts = 0;
          t.env.MAIL_FILES = wrapBucket(bucket, {
            put: async (...args) => {
              const attempt = ++puts;
              if (attempt === 1) {
                firstEntered.resolve();
                await releaseFirst.promise;
              } else if (attempt === 2) {
                retryEntered.resolve();
                await releaseRetry.promise;
              } else assert.fail("An exact overlapping retry must perform only two object puts");
              return bucket.put(...args);
            },
          });
          const db = createDb(t.env.DB);
          const snapshot = async () => {
            const [row] = await db.select().from(mail).where(eq(mail.id, t.id));
            assert.ok(row);
            return row;
          };
          const before = await snapshot();
          const upload = { ...file, uploadId: crypto.randomUUID() };
          first = t.call(t.path, "POST", upload, cookie);
          await Promise.race([
            firstEntered.promise,
            first.then((response) => {
              throw new Error(`First upload settled before object barrier: ${response.status}`);
            }),
          ]);
          retry = t.call(t.path, "POST", upload, cookie);
          await Promise.race([
            retryEntered.promise,
            retry.then((response) => {
              throw new Error(`Retry settled before pending object barrier: ${response.status}`);
            }),
          ]);
          // Both requests have observed the same pending reservation before either publishes.
          const pending = await db.select().from(mailAttachment);
          assert.equal(pending.length, 1);
          assert.equal(pending[0]!.state, "pending");
          releaseFirst.resolve();
          const uploaded = await first;
          assert.equal(uploaded.status, 201);
          const { attachment } = (await uploaded.json()) as { attachment: { id: string } };
          const published = await snapshot();
          assert.equal(published.attachmentRevision, before.attachmentRevision + 1);
          assert.equal(published.sendRevision, before.sendRevision + 1);
          if (sendBeforeRetrySettles) {
            assert.equal(
              (await t.call(`/api/mail/${t.id}/send`, "POST", await sendInput(t, t.id), cookie))
                .status,
              200,
            );
            assert.equal(sends, 1);
            assert.equal((await snapshot()).folder, "sent");
          }
          const beforeLoser = await snapshot();
          releaseRetry.resolve();
          const recovered = await retry;
          assert.equal(recovered.status, 201);
          assert.equal(
            ((await recovered.json()) as { attachment: { id: string } }).attachment.id,
            attachment.id,
          );
          const afterLoser = await snapshot();
          for (const field of [
            "attachmentRevision",
            "sendRevision",
            "folder",
            "deliveryState",
            "activeSendAttemptId",
          ] as const)
            assert.equal(
              afterLoser[field],
              beforeLoser[field],
              `A no-effect retry must not mutate ${field}`,
            );
          const rows = await db.select().from(mailAttachment);
          assert.deepEqual(
            rows.map((row) => [row.id, row.mailId, row.state]),
            [[attachment.id, t.id, "ready"]],
          );
          assert.equal((await bucket.list()).objects.length, 1);
          assert.equal(
            readAttachment.response.parse(
              await (await t.call(`${t.path}/${attachment.id}`, "GET", undefined, cookie)).json(),
            ).content,
            file.content,
          );
          assert.equal(puts, 2);
          if (sendBeforeRetrySettles) {
            assert.equal(
              (await t.call(`/api/mail/${t.id}/send`, "POST", await sendInput(t, t.id), cookie))
                .status,
              409,
            );
          }
          assert.equal(sends, sendBeforeRetrySettles ? 1 : 0);
        } finally {
          releaseFirst.resolve();
          releaseRetry.resolve();
          await Promise.allSettled([first, retry]);
          await t.dispose();
        }
      },
    );
  }
});

test("an interrupted upload completes on retry without a duplicate and never resurrects a removed file", async () => {
  const t = await setup();
  const bucket = t.env.MAIL_FILES!;
  let failures = 1;
  t.env.MAIL_FILES = wrapBucket(bucket, {
    put: async (...args) => {
      if (failures-- > 0) throw new Error("Object write interrupted");
      return bucket.put(...args);
    },
  });
  try {
    const retried = { ...file, uploadId: crypto.randomUUID() };
    assert.equal((await t.call(t.path, "POST", retried)).status, 500);
    assert.equal(
      listAttachments.response.parse(await (await t.call(t.path)).json()).attachments.length,
      0,
    );
    const completed = await t.call(t.path, "POST", retried);
    assert.equal(completed.status, 201);
    const { attachment } = (await completed.json()) as { attachment: { id: string } };
    assert.equal(
      readAttachment.response.parse(await (await t.call(`${t.path}/${attachment.id}`)).json())
        .content,
      file.content,
    );
    const db = createDb(t.env.DB);
    const [draft] = await db.select().from(mail).where(eq(mail.id, t.id));
    const rows = await db
      .select()
      .from(mailAttachment)
      .where(eq(mailAttachment.organizationId, draft!.organizationId));
    assert.deepEqual(
      rows.map((row) => [row.id, row.state]),
      [[attachment.id, "ready"]],
    );
    assert.equal((await t.call(`${t.path}/${attachment.id}`, "DELETE")).status, 200);
    assert.equal((await t.call(t.path, "POST", retried)).status, 409);
    assert.equal(
      listAttachments.response.parse(await (await t.call(t.path)).json()).attachments.length,
      0,
    );
    // The same client ID in another draft addresses a separate reservation.
    const other = (await (
      await t.call("/api/mail/drafts", "POST", {
        requestId: crypto.randomUUID(),
        mailboxId: t.boxes.mailboxes[0]!.id,
        subject: "Other",
        text: "Another draft.",
      })
    ).json()) as { message: { id: string } };
    const elsewhere = await t.call(`/api/mail/${other.message.id}/attachments`, "POST", retried);
    assert.equal(elsewhere.status, 201);
    assert.notEqual(
      ((await elsewhere.json()) as { attachment: { id: string } }).attachment.id,
      attachment.id,
    );
  } finally {
    await t.dispose();
  }
});

test("file validation and actual streamed byte limits apply before storing content", async () => {
  const t = await setup();
  try {
    for (const value of [
      { ...file, filename: "../secret" },
      { ...file, type: "text/html\r\nBad: value" },
      { ...file, content: "invalid!" },
      { ...file, content: "Zh==" },
    ]) {
      assert.equal((await t.call(t.path, "POST", value)).status, 422);
    }
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_EMAIL_BYTES + 4097));
        controller.close();
      },
    });
    assert.equal(
      (
        await t.request(t.path, {
          cookie: t.owner.cookie,
          method: "POST",
          headers: { "content-type": "application/json", "content-length": "1" },
          body: oversized,
          duplex: "half",
        } as RequestInit & { cookie: string })
      ).status,
      413,
    );
    assert.equal((await t.env.MAIL_FILES!.list()).objects.length, 0);
  } finally {
    await t.dispose();
  }
});

test("concurrent files obey the aggregate byte limit; detached bytes become inaccessible and are swept", async () => {
  const t = await setup();
  try {
    const large = new Uint8Array(MAX_ATTACHMENT_BYTES / 2 + 3).fill(7);
    const attach = (cookie: string) =>
      t.request(t.path + "/content", {
        cookie,
        method: "POST",
        body: large,
        headers: {
          "content-type": "application/octet-stream",
          [ATTACHMENT_METADATA_HEADER]: encodeURIComponent(
            JSON.stringify({
              filename: "Résumé.bin",
              type: file.type,
              uploadId: crypto.randomUUID(),
            }),
          ),
        },
      });
    assert.equal((await attach(t.foreign.cookie)).status, 404);
    const results = await Promise.all([attach(t.owner.cookie), attach(t.owner.cookie)]);
    assert.deepEqual(results.map((response) => response.status).sort(), [201, 409]);
    const listed = listAttachments.response.parse(await (await t.call(t.path)).json());
    assert.equal(listed.attachments.length, 1);
    const { id, size, filename } = listed.attachments[0]!;
    assert.equal(size, large.byteLength);
    assert.equal(filename, "Résumé.bin");
    assert.equal((await t.call(`${t.path}/${id}`, "DELETE")).status, 200);
    assert.equal((await t.call(`${t.path}/${id}`)).status, 404);
    await sweepAttachments(t.env, Date.now() + 25 * 60 * 60 * 1000);
    await assertRetiredThenPurged(t.env);
    assert.equal((await t.call(t.path, "POST", file)).status, 201);
  } finally {
    await t.dispose();
  }
});

test("an upload finishing after the send claim cannot change the delivered files", async () => {
  const t = await setup(),
    entered = latch(),
    release = latch();
  const bucket = t.env.MAIL_FILES!;
  t.env.MAIL_FILES = wrapBucket(bucket, {
    put: async (...args) => {
      entered.resolve();
      await release.promise;
      return bucket.put(...args);
    },
  });
  try {
    const upload = t.call(t.path, "POST", file);
    await entered.promise;
    assert.equal(
      (await t.call(`/api/mail/${t.id}/send`, "POST", await sendInput(t, t.id))).status,
      200,
    );
    release.resolve();
    assert.equal((await upload).status, 409);
    assert.equal(
      t.outbox.findLast((message) => message.template === "user-message")?.attachments?.length,
      0,
    );
    assert.equal(
      listAttachments.response.parse(await (await t.call(t.path)).json()).attachments.length,
      0,
    );
  } finally {
    release.resolve();
    await t.dispose();
  }
});

test("a removal during file preparation invalidates the send snapshot without delivery", async () => {
  const t = await setup(),
    entered = latch(),
    release = latch();
  const bucket = t.env.MAIL_FILES!;
  try {
    const { attachment } = (await (await t.call(t.path, "POST", file)).json()) as {
      attachment: { id: string };
    };
    t.env.MAIL_FILES = wrapBucket(bucket, {
      get: async (...args) => {
        const object = await bucket.get(...args);
        entered.resolve();
        await release.promise;
        return object;
      },
    });
    const send = t.call(`/api/mail/${t.id}/send`, "POST", await sendInput(t, t.id));
    await entered.promise;
    assert.equal((await t.call(`${t.path}/${attachment.id}`, "DELETE")).status, 200);
    release.resolve();
    assert.equal((await send).status, 409);
    assert.equal(t.outbox.filter((message) => message.template === "user-message").length, 0);
    assert.equal(
      (await createDb(t.env.DB).select().from(mail).where(eq(mail.id, t.id)))[0]!.deliveryState,
      "idle",
    );
  } finally {
    release.resolve();
    await t.dispose();
  }
});

test("missing or damaged file bytes leave delivery idle without contacting the sender", async () => {
  const t = await setup();
  try {
    const { attachment } = (await (await t.call(t.path, "POST", file)).json()) as {
      attachment: { id: string };
    };
    const [row] = await createDb(t.env.DB)
      .select()
      .from(mailAttachment)
      .where(eq(mailAttachment.id, attachment.id));
    await t.env.MAIL_FILES!.put(row!.objectKey, new Uint8Array(row!.size).fill(1), {
      customMetadata: workspaceObject(row!.organizationId),
    });
    assert.equal(
      (await t.call(`/api/mail/${t.id}/send`, "POST", await sendInput(t, t.id))).status,
      503,
    );
    assert.equal(
      (await createDb(t.env.DB).select().from(mail).where(eq(mail.id, t.id)))[0]!.deliveryState,
      "idle",
    );
    await t.env.MAIL_FILES!.delete(row!.objectKey);
    assert.equal((await t.call(`${t.path}/${attachment.id}`)).status, 503);
    assert.equal(t.outbox.filter((message) => message.template === "user-message").length, 0);
  } finally {
    await t.dispose();
  }
});

function mime(address: string, messageId: string) {
  return [
    `From: Sender <sender@example.test>`,
    `To: ${address}`,
    `Message-ID: <${messageId}@example.test>`,
    "Subject: Incoming files",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="files"',
    "",
    "--files",
    "Content-Type: text/plain",
    "",
    "Here is a file.",
    "--files",
    "Content-Type: application/octet-stream",
    'Content-Disposition: attachment; filename="../bytes.bin"',
    "Content-Transfer-Encoding: base64",
    "",
    "AAH+/w==",
    "--files",
    "Content-Type: image/png",
    'Content-Disposition: inline; filename="icon.png"',
    "Content-ID: <icon@example.test>",
    "Content-Transfer-Encoding: base64",
    "",
    "iVBORw==",
    "--files--",
    "",
  ].join("\r\n");
}
async function deliver(t: Awaited<ReturnType<typeof setup>>, value: string) {
  let rejected: string | null = null;
  const data = new TextEncoder().encode(value);
  const message = {
    from: "sender@example.test",
    to: t.boxes.mailboxes[0]!.address,
    raw: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(data);
        controller.close();
      },
    }),
    rawSize: data.byteLength,
    headers: new Headers(),
    setReject(reason: string) {
      rejected = reason;
    },
    forward: async () => ({ messageId: "forward-test" }),
    reply: async () => ({ messageId: "reply-test" }),
  } satisfies ForwardableEmailMessage;
  await receiveEmail(message, t.env, { waitUntil() {} });
  return rejected;
}
test("MIME files survive byte-for-byte with inline metadata; duplicates never duplicate mail or file references", async () => {
  const t = await setup();
  try {
    const raw = mime(t.boxes.mailboxes[0]!.address, "inbound-one");
    assert.equal(await deliver(t, raw), null);
    assert.equal(await deliver(t, raw), null);
    const messages = await createDb(t.env.DB)
      .select()
      .from(mail)
      .where(eq(mail.messageId, "<inbound-one@example.test>"));
    assert.equal(messages.length, 1);
    const path = `/api/mail/${messages[0]!.id}/attachments`;
    const rows = listAttachments.response.parse(await (await t.call(path)).json()).attachments;
    assert.equal(rows.length, 2);
    const first = rows.find((row) => row.filename === ".._bytes.bin")!;
    assert.equal(
      readAttachment.response.parse(await (await t.call(`${path}/${first.id}`)).json()).content,
      "AAH+/w==",
    );
    assert.equal(rows.find((row) => row.filename === "icon.png")!.contentId, "<icon@example.test>");
    await sweepAttachments(t.env, Date.now() + 25 * 60 * 60 * 1000);
    assert.equal((await t.env.MAIL_FILES!.list()).objects.length, 3);
    await createDb(t.env.DB)
      .delete(organization)
      .where(eq(organization.id, messages[0]!.organizationId));
    await sweepAttachments(t.env, Date.now() + 25 * 60 * 60 * 1000);
    await sweepInboundOriginals(t.env, Date.now() + 25 * 60 * 60 * 1000);
    await assertRetiredThenPurged(t.env);
  } finally {
    await t.dispose();
  }
});
test("Email Routing can retain more attachments than the structured sender accepts", async () => {
  const t = await setup();
  try {
    const parts = Array.from({ length: 129 }, (_, i) =>
      [
        "--files",
        "Content-Type: application/octet-stream",
        'Content-Disposition: attachment; filename="file-' + i + '.bin"',
        "Content-Transfer-Encoding: base64",
        "",
        "QQ==",
      ].join("\r\n"),
    ).join("\r\n");
    const raw = mime(t.boxes.mailboxes[0]!.address, "many-files").replace(
      "--files--",
      parts + "\r\n--files--",
    );
    assert.equal(await deliver(t, raw), null);
    assert.equal(await deliver(t, raw), null);
    const [message] = await createDb(t.env.DB)
      .select()
      .from(mail)
      .where(eq(mail.messageId, "<many-files@example.test>"));
    const path = "/api/mail/" + message!.id + "/attachments";
    const { attachments } = listAttachments.response.parse(await (await t.call(path)).json());
    assert.equal(attachments.length, 131);
    const last = attachments.find((row) => row.filename === "file-128.bin");
    const download = await t.call(path + "/" + last!.id + "/content");
    assert.equal(download.status, 200);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), Uint8Array.of(65));
  } finally {
    await t.dispose();
  }
});

test("large incoming mail is retained up to Email Routing’s 25 MiB", async () => {
  const t = await setup();
  try {
    const address = t.boxes.mailboxes[0]!.address;
    const bytes = new Uint8Array(12 * 1024 * 1024).map((_, index) => index % 251);
    const base64 = Buffer.from(bytes).toString("base64").replace(/.{76}/g, "$&\r\n");
    const raw = [
      "From: Sender <sender@example.test>",
      `To: ${address}`,
      "Message-ID: <inbound-large@example.test>",
      "Subject: Signed contract",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="files"',
      "",
      "--files",
      "Content-Type: text/plain",
      "",
      "The scanned contract is attached.",
      "--files",
      "Content-Type: application/pdf",
      'Content-Disposition: attachment; filename="contract.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      base64,
      "--files--",
      "",
    ].join("\r\n");
    // Receiving stores the original and its file without reading either back.
    const bucket = t.env.MAIL_FILES!;
    let reads = 0;
    t.env.MAIL_FILES = wrapBucket(bucket, {
      get: (...args: Parameters<R2Bucket["get"]>) => {
        reads++;
        return bucket.get(...args);
      },
    });
    assert.equal(await deliver(t, raw), null);
    t.env.MAIL_FILES = bucket;
    assert.equal(reads, 0);
    const [message] = await createDb(t.env.DB)
      .select()
      .from(mail)
      .where(eq(mail.messageId, "<inbound-large@example.test>"));
    const [file] = await createDb(t.env.DB)
      .select()
      .from(mailAttachment)
      .where(eq(mailAttachment.mailId, message!.id));
    assert.equal(file!.size, bytes.byteLength);
    const stored = await t.env.MAIL_FILES!.get(file!.objectKey);
    assert.deepEqual(new Uint8Array(await stored!.arrayBuffer()), bytes);

    // The binary download streams exact bytes with an ETag and honours ranges.
    const content = `/api/mail/${message!.id}/attachments/${file!.id}/content`;
    const whole = await t.call(content);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get("content-type"), "application/octet-stream");
    assert.equal(whole.headers.get("content-length"), String(bytes.byteLength));
    assert.match(whole.headers.get("content-disposition")!, /^attachment; filename="contract.pdf"/);
    const etag = whole.headers.get("etag")!;
    assert.match(etag, /^"[0-9a-f]{32}"$/);
    assert.ok(!etag.includes(file!.sha256.slice(0, 32)), "the ETag is not the storage digest");
    assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), bytes);
    const ranged = (range: string, headers: Record<string, string> = {}) =>
      t.request(content, { cookie: t.owner.cookie, headers: { range, ...headers } });
    const middle = await ranged("bytes=65530-200009");
    assert.equal(middle.status, 206);
    assert.equal(middle.headers.get("content-range"), `bytes 65530-200009/${bytes.byteLength}`);
    assert.deepEqual(new Uint8Array(await middle.arrayBuffer()), bytes.subarray(65530, 200010));
    const tail = await ranged("bytes=-5");
    assert.equal(tail.status, 206);
    assert.deepEqual(new Uint8Array(await tail.arrayBuffer()), bytes.subarray(-5));
    assert.equal((await ranged(`bytes=${bytes.byteLength}-`)).status, 416);
    // A stale validator serves the whole current file instead of a range.
    assert.equal((await ranged("bytes=0-9", { "if-range": '"stale"' })).status, 200);
    const unchanged = await t.request(content, {
      cookie: t.owner.cookie,
      headers: { "if-none-match": etag },
    });
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers.get("cache-control"), "no-store");
    assert.equal((await t.call(content, "GET", undefined, t.foreign.cookie)).status, 404);
    // Same-size different bytes: the whole download fails its digest at the end.
    await t.env.MAIL_FILES!.put(
      file!.objectKey,
      bytes.map((value) => value ^ 1),
      {
        customMetadata: workspaceObject(file!.organizationId),
      },
    );
    const damaged = await t.call(content);
    assert.equal(damaged.status, 200);
    await assert.rejects(damaged.arrayBuffer());
    await t.env.MAIL_FILES!.put(file!.objectKey, bytes.subarray(1), {
      customMetadata: workspaceObject(file!.organizationId),
    });
    assert.equal((await t.call(content)).status, 503);

    let rejected: string | null = null;
    await receiveEmail(
      {
        from: "sender@example.test",
        to: address,
        raw: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
        rawSize: MAX_INBOUND_MESSAGE_BYTES + 1,
        headers: new Headers(),
        setReject(reason: string) {
          rejected = reason;
        },
        forward: async () => ({ messageId: "forward-test" }),
        reply: async () => ({ messageId: "reply-test" }),
      } satisfies ForwardableEmailMessage,
      t.env,
      { waitUntil() {} },
    );
    assert.equal(rejected, "Message exceeds 25 MiB.");
  } finally {
    await t.dispose();
  }
});
test("an interrupted incoming object write never publishes a body-only message, and retry preserves all files", async () => {
  const t = await setup(),
    bucket = t.env.MAIL_FILES!;
  try {
    t.env.MAIL_FILES = wrapBucket(bucket, {
      put: async () => {
        throw new Error("storage unavailable");
      },
    });
    const raw = mime(t.boxes.mailboxes[0]!.address, "inbound-retry");
    await assert.rejects(deliver(t, raw));
    assert.equal(
      (
        await createDb(t.env.DB)
          .select()
          .from(mail)
          .where(eq(mail.messageId, "<inbound-retry@example.test>"))
      ).length,
      0,
    );
    t.env.MAIL_FILES = bucket;
    assert.equal(await deliver(t, raw), null);
    const [message] = await createDb(t.env.DB)
      .select()
      .from(mail)
      .where(eq(mail.messageId, "<inbound-retry@example.test>"));
    assert.equal(
      listAttachments.response.parse(
        await (await t.call(`/api/mail/${message!.id}/attachments`)).json(),
      ).attachments.length,
      2,
    );
  } finally {
    await t.dispose();
  }
});

test("ambiguous hosted delivery retains all files and blocks another send or removal", async () => {
  const t = await setup();
  try {
    let cookie = await t.verifyEmail("files-owner@example.test", t.owner.cookie);
    const { attachment } = (await (await t.call(t.path, "POST", file)).json()) as {
      attachment: { id: string };
    };
    await initializeAccountSecurityEnvironment(t.env.DB, t.env.AUTH_SECURITY_GENERATION!);
    t.env.APP_ENV = "staging";
    // An unenrolled hosted account opens its files without a factor (ADR 0171).
    // This test enrolls one so delivery also runs under an assured session.
    assert.equal((await t.request(t.path, { cookie })).status, 200);
    const primary = await t.request("/api/account-security/primary", {
      cookie,
      method: "POST",
      body: JSON.stringify({ password: "correct-horse-battery" }),
    });
    assert.equal(primary.status, 200);
    const started = await t.request("/api/account-security/enrollment", {
      cookie,
      method: "POST",
      body: "{}",
    });
    assert.equal(started.status, 200);
    const enrollment = (await started.json()) as { enrollmentId: string; manualKey: string };
    const secret = new TextDecoder().decode(base32.decode(enrollment.manualKey));
    const confirmed = await t.request("/api/account-security/enrollment/verify", {
      cookie,
      method: "POST",
      body: JSON.stringify({
        enrollmentId: enrollment.enrollmentId,
        code: await createOTP(secret, { digits: 6, period: 30 }).totp(),
        recoverySaved: true,
      }),
    });
    assert.equal(confirmed.status, 200, "synthetic hosted owner must complete account protection");
    cookie = mergeCookies(cookie, confirmed);
    let sends = 0;
    t.env.EMAIL = {
      send: async () => {
        sends++;
        throw new Error("Lost provider response");
      },
    };
    const send = async () =>
      t.call(`/api/mail/${t.id}/send`, "POST", await sendInput(t, t.id), cookie);
    assert.equal(
      (await send()).status,
      200,
      JSON.stringify(t.logs.findLast((row) => row.level === "error")),
    );
    assert.equal((await send()).status, 409);
    assert.equal(sends, 1);
    assert.equal(
      (await t.call(`${t.path}/${attachment.id}`, "DELETE", undefined, cookie)).status,
      409,
    );
    const result = readAttachment.response.parse(
      await (await t.call(`${t.path}/${attachment.id}`, "GET", undefined, cookie)).json(),
    );
    assert.equal(result.content, file.content);
    await sweepAttachments(t.env, Date.now() + 25 * 60 * 60 * 1000);
    assert.equal((await t.env.MAIL_FILES!.list()).objects.length, 1);
  } finally {
    await t.dispose();
  }
});

test("the attachment count boundary is atomic under simultaneous empty-file uploads", async () => {
  const t = await setup();
  try {
    const results = await Promise.all(
      Array.from({ length: 33 }, (_, index) =>
        t.call(t.path, "POST", { ...file, filename: `file-${index}.txt`, content: "" }),
      ),
    );
    assert.equal(results.filter((response) => response.status === 201).length, 32);
    assert.equal(results.filter((response) => response.status === 409).length, 1);
    assert.equal(
      listAttachments.response.parse(await (await t.call(t.path)).json()).attachments.length,
      32,
    );
  } finally {
    await t.dispose();
  }
});

test("sample-mail seeding stays within D1's per-statement parameter limit", async () => {
  const t = await setup();
  try {
    assert.equal((await t.call("/api/demo", "POST", {})).status, 200);
  } finally {
    await t.dispose();
  }
});
