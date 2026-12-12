import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudflareSender } from "../../src/worker/email/senders.ts";
import type { SendAttachment } from "../../src/worker/attachments.ts";
import { createNativeEmailCapture } from "../support/native-email.ts";

const nativeAttachmentFixtures = [
  {
    filename: "note.txt",
    type: "text/plain",
    bytes: Buffer.from("CloudMail native bytes check.\n"),
  },
  {
    filename: "bytes.bin",
    type: "application/octet-stream",
    bytes: Buffer.from([0, 1, 127, 128, 255, 254, 10, 13]),
  },
  {
    filename: "icon.png",
    type: "image/png",
    bytes: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  },
];

test("Cloudflare sender gives the actual native SDK original attachment bytes, including inline files", async () => {
  const native = await createNativeEmailCapture();
  const attachments: SendAttachment[] = nativeAttachmentFixtures.map((file, index) => ({
    filename: file.filename,
    type: file.type,
    content: Uint8Array.from(file.bytes).buffer,
    ...(index === 2
      ? { disposition: "inline", contentId: "<icon@example.test>" }
      : { disposition: "attachment" }),
  }));
  const original = structuredClone(attachments);
  try {
    const sender = cloudflareSender({}, native.binding, "pilot@example.test");
    await sender.send({
      to: "owner@example.test",
      subject: "Synthetic byte integrity",
      text: "Synthetic fixture only.",
      html: "",
      template: "user-message",
      attachments,
    });
    const payload = native.messages[0]!.attachments!;
    for (const [index, file] of payload.entries()) {
      assert.ok(file.content instanceof ArrayBuffer);
      assert.deepEqual(Buffer.from(file.content), nativeAttachmentFixtures[index]!.bytes);
      assert.deepEqual({ ...file, content: original[index]!.content }, original[index]);
    }
    const captured = await native.files(3);
    assert.deepEqual(
      captured.map((bytes) => bytes.toString("hex")).sort(),
      nativeAttachmentFixtures.map((file) => file.bytes.toString("hex")).sort(),
    );
    assert.deepEqual(attachments, original);
  } finally {
    await native.dispose();
  }
});
