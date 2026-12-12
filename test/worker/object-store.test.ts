import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { createTestD1 } from "../support/d1.ts";
import { receiveEmail } from "../../src/worker/inbound.ts";
import { ObjectEncryptionError } from "../../src/worker/object-encryption.ts";
import { withObjectEncryption } from "../../src/worker/object-store.ts";

const marker = "canary-stored-file-7341";
const ring = Buffer.alloc(32, 9).toString("base64");

test("files written through the app are stored encrypted and read back as plaintext", async () => {
  const t = await createTestApp();
  try {
    const { cookie } = await t.signUp("stored-files@example.test");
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
    const path = `/api/mail/${draft.message.id}/attachments`;
    const content = Buffer.from(`${marker} attachment`).toString("base64");
    const uploaded = await call(path, "POST", { filename: "a.txt", type: "text/plain", content });
    assert.equal(uploaded.status, 201);
    const { id } = ((await uploaded.json()) as { attachment: { id: string } }).attachment;
    assert.equal(
      ((await (await call(`${path}/${id}`)).json()) as { content: string }).content,
      content,
    );

    const raw = `From: sender@example.test\r\nTo: ${mailboxes[0]!.address}\r\nSubject: Hello\r\nMessage-ID: <stored@example.test>\r\n\r\n${marker} original\r\n`;
    await receiveEmail(
      {
        from: "sender@example.test",
        to: mailboxes[0]!.address,
        raw: new Response(raw).body!,
        rawSize: raw.length,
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

    const listed = await t.storedFiles.list();
    const prefixes = new Set(listed.objects.map((object) => object.key.split("/")[0]));
    assert.ok(prefixes.has("attachments") && prefixes.has("originals"), [...prefixes].join());
    for (const { key } of listed.objects) {
      const stored = (await t.storedFiles.get(key))!;
      assert.equal(stored.customMetadata!["senlo-enc"], "1", key);
      assert.ok(!(await stored.text()).includes(marker), key);
    }
  } finally {
    await t.dispose();
  }
});

test("stored-file encryption installs once and refuses unsafe settings", async (context) => {
  const d1 = await createTestD1();
  context.after(d1.dispose);
  const base = { DB: d1.db, MAIL_FILES: d1.filesBucket, BETTER_AUTH_SECRET: "auth-secret" };
  // Without a key, files stay as they are.
  assert.equal(withObjectEncryption(base).MAIL_FILES, d1.filesBucket);
  const once = withObjectEncryption({ ...base, MAIL_OBJECT_KEY: ring });
  assert.notEqual(once.MAIL_FILES, d1.filesBucket);
  assert.equal(withObjectEncryption(once).MAIL_FILES, once.MAIL_FILES);
  for (const env of [
    { ...base, MAIL_OBJECT_ENCRYPTION: "strict" },
    { ...base, MAIL_OBJECT_KEY: ring, MAIL_OBJECT_ENCRYPTION: "off" },
    { ...base, MAIL_OBJECT_KEY: ring, ACCOUNT_FACTOR_KEY: ring },
  ])
    assert.throws(() => withObjectEncryption(env), ObjectEncryptionError);
  const strict = withObjectEncryption({
    ...base,
    MAIL_OBJECT_KEY: ring,
    MAIL_OBJECT_ENCRYPTION: "strict",
  });
  await d1.filesBucket.put("attachments/legacy", "plain");
  await assert.rejects(strict.MAIL_FILES!.get("attachments/legacy"), ObjectEncryptionError);
});
