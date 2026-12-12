import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { seedWholeServiceBackupFixture } from "../support/service-backup-seed.ts";
import { receiveEmail } from "../../src/worker/inbound.ts";
import { MULTIPART_PART_BYTES } from "../../src/worker/object-encryption.ts";
import { encryptLegacyFiles } from "../../src/worker/object-migration.ts";
import { withObjectEncryption } from "../../src/worker/object-store.ts";

const HOSTED = [
  "originals/",
  "attachments/",
  "mail-import-v2/chunks/",
  "mail-import-v2/sealed/",
  "mail-source/",
  "mail-source-item/",
  "source-mapping-execution/",
];
const ring = Buffer.alloc(32, 77).toString("base64");

test("nightly passes rewrite legacy files under their workspace and keep sealed receipts current", async () => {
  // Legacy state: the app ran without a key, so every file is plaintext.
  const t = await createTestApp({ MAIL_OBJECT_KEY: undefined, MAIL_OBJECT_ENCRYPTION: "lenient" });
  try {
    const db = t.env.DB,
      raw = t.storedFiles;
    await seedWholeServiceBackupFixture(db, raw);
    const { cookie } = await t.signUp("legacy-files@example.test");
    const call = (path: string, method = "GET", body?: unknown) =>
      t.request(path, { cookie, method, ...(body ? { body: JSON.stringify(body) } : {}) });
    const { mailboxes } = (await (await call("/api/mailboxes")).json()) as {
      mailboxes: { id: string; address: string }[];
    };
    const draft = (await (
      await call("/api/mail/drafts", "POST", {
        requestId: crypto.randomUUID(),
        mailboxId: mailboxes[0]!.id,
        to: "recipient@example.test",
        subject: "Files",
        text: "Attached.",
      })
    ).json()) as { message: { id: string } };
    const content = Buffer.from("legacy attachment").toString("base64");
    assert.equal(
      (
        await call(`/api/mail/${draft.message.id}/attachments`, "POST", {
          filename: "a.txt",
          type: "text/plain",
          content,
        })
      ).status,
      201,
    );
    const mime = `From: sender@example.test\r\nTo: ${mailboxes[0]!.address}\r\nSubject: Hi\r\nMessage-ID: <legacy@example.test>\r\n\r\nLegacy original\r\n`;
    await receiveEmail(
      {
        from: "sender@example.test",
        to: mailboxes[0]!.address,
        raw: new Response(mime).body!,
        rawSize: mime.length,
        headers: new Headers(),
        setReject(reason: string) {
          throw new Error(reason);
        },
        forward: async () => ({ messageId: "forward-test" }),
        reply: async () => ({ messageId: "reply-test" }),
      } satisfies ForwardableEmailMessage,
      t.env,
      { waitUntil() {} },
    );
    // One file larger than a multipart part takes the streaming path.
    const large = "mail-source/fixture-alpha-source-part-pending/0",
      largeBytes = new Uint8Array(MULTIPART_PART_BYTES + 3).fill(7);
    await raw.put(large, largeBytes);
    // Expected plaintext of every hosted file, read before migration.
    const before = new Map<string, Uint8Array>();
    for (const { key } of (await raw.list({ limit: 1000 })).objects)
      if (HOSTED.some((prefix) => key.startsWith(prefix)))
        before.set(key, new Uint8Array(await (await raw.get(key))!.arrayBuffer()));
    assert.ok([...before.keys()].some((key) => key.startsWith("attachments/")));
    assert.ok([...before.keys()].some((key) => key.startsWith("originals/")));

    const attempts = async () =>
      (
        await db
          .prepare("SELECT id,state,object_key,etag,version FROM mail_import_object_attempt")
          .all<{ id: string; state: string; object_key: string; etag: string; version: string }>()
      ).results;
    // Point receipts at their live files, as a completed seal leaves them.
    for (const attempt of await attempts()) {
      const head = await raw.head(attempt.object_key);
      if (head)
        await db
          .prepare("UPDATE mail_import_object_attempt SET etag=?,version=? WHERE id=?")
          .bind(head.etag, head.version, attempt.id)
          .run();
    }
    const [ready, inFlight] = (await attempts()).filter((attempt) => attempt.state === "ready");
    assert.ok(ready && inFlight);
    // A seal still in flight keeps its file until that seal settles.
    await db
      .prepare("UPDATE mail_import_object_attempt SET state='sealing' WHERE id=?")
      .bind(inFlight.id)
      .run();

    const env = { ...t.env, MAIL_FILES: raw, MAIL_OBJECT_KEY: ring };
    // No key or strict mode never migrates; freshly written files wait to settle.
    assert.equal(await encryptLegacyFiles(t.env), null);
    assert.equal(await encryptLegacyFiles({ ...env, MAIL_OBJECT_ENCRYPTION: "strict" }), null);
    assert.equal((await encryptLegacyFiles(env))!.encrypted, 0);
    const later = Date.now() + 2 * 60 * 60 * 1000;
    let encrypted = 0;
    for (let pass = 0; pass < 4; pass++)
      encrypted += (await encryptLegacyFiles(env, later))!.encrypted;
    assert.equal(encrypted, before.size - 1);

    const strict = withObjectEncryption({ ...env, MAIL_OBJECT_ENCRYPTION: "strict" }).MAIL_FILES!;
    for (const [key, bytes] of before) {
      const head = (await raw.head(key))!;
      if (key === inFlight.object_key) {
        assert.equal(head.customMetadata?.["senlo-enc"], undefined);
        continue;
      }
      assert.equal(head.customMetadata?.["senlo-enc"], "1", key);
      const opened = (await strict.get(key)) as R2ObjectBody;
      assert.deepEqual(new Uint8Array(await opened.arrayBuffer()), bytes, key);
    }
    assert.deepEqual(new Uint8Array(await (await strict.get(large))!.arrayBuffer()), largeBytes);
    const current = async () => (await attempts()).find((attempt) => attempt.id === ready.id)!;
    const sealedHead = (await raw.head(ready.object_key))!;
    assert.deepEqual(
      [(await current()).etag, (await current()).version],
      [sealedHead.etag, sealedHead.version],
    );

    // A pass interrupted between the file and its receipt is repaired only once
    // the file's plaintext matches the sealed declaration.
    const declared = await db
      .prepare(
        "SELECT o.id,o.sha256 FROM mail_import_object o JOIN mail_import_object_attempt a ON a.object_id=o.id WHERE a.id=?",
      )
      .bind(ready.id)
      .first<{ id: string; sha256: string }>();
    await db
      .prepare("UPDATE mail_import_object_attempt SET etag='\"stale\"' WHERE id=?")
      .bind(ready.id)
      .run();
    await db
      .prepare("UPDATE mail_import_object SET sha256=? WHERE id=?")
      .bind("0".repeat(64), declared!.id)
      .run();
    let rebound = 0;
    for (let pass = 0; pass < 4; pass++) rebound += (await encryptLegacyFiles(env, later))!.rebound;
    assert.equal(rebound, 0);
    assert.equal((await current()).etag, '"stale"');
    await db
      .prepare("UPDATE mail_import_object SET sha256=? WHERE id=?")
      .bind(declared!.sha256, declared!.id)
      .run();
    for (let pass = 0; pass < 4; pass++) rebound += (await encryptLegacyFiles(env, later))!.rebound;
    assert.equal(rebound, 1);
    assert.equal((await current()).etag, sealedHead.etag);
  } finally {
    await t.dispose();
  }
});
