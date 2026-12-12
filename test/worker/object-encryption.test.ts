import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestD1 } from "../support/d1.ts";
import {
  encryptedObjectStore,
  MULTIPART_PART_BYTES,
  ObjectEncryptionError,
  plaintextSize,
  SEGMENT_BYTES,
  storedSize,
  streamStoredFile,
  type ObjectKeyPort,
} from "../../src/worker/object-encryption.ts";

/** In-memory workspace keys with an adjustable current version. */
function keyPort() {
  const keys = new Map<string, Promise<CryptoKey>>();
  const current = new Map<string, number>();
  const key = (org: string, version: number) => {
    const id = `${org}:${version}`;
    if (!keys.has(id))
      keys.set(
        id,
        crypto.subtle.importKey("raw", crypto.getRandomValues(new Uint8Array(32)), "HKDF", false, [
          "deriveKey",
        ]),
      );
    return keys.get(id)!;
  };
  const port: ObjectKeyPort = {
    async current(org) {
      const version = current.get(org) ?? 1;
      return { version, key: await key(org, version) };
    },
    async get(org, version) {
      if (!keys.has(`${org}:${version}`)) throw new ObjectEncryptionError();
      return key(org, version);
    },
  };
  return { port, rotate: (org: string, version: number) => current.set(org, version) };
}

function bytes(length: number, seed = 1) {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}
const org = { "senlo-org": "org-1" };

async function setup(strict = false) {
  const d1 = await createTestD1();
  const keys = keyPort();
  return {
    ...d1,
    keys,
    raw: d1.filesBucket,
    store: encryptedObjectStore(d1.filesBucket, keys.port, { strict }),
  };
}

test("sizes round-trip across segment boundaries and are reported as plaintext", async (context) => {
  const t = await setup();
  context.after(t.dispose);
  for (const size of [
    0,
    1,
    SEGMENT_BYTES - 1,
    SEGMENT_BYTES,
    SEGMENT_BYTES + 1,
    3 * SEGMENT_BYTES + 5,
  ]) {
    const key = `attachments/size-${size}`,
      value = bytes(size, size);
    const written = await t.store.put(key, value, {
      customMetadata: { ...org, label: "kept" },
      httpMetadata: { contentType: "application/octet-stream" },
    });
    assert.equal(written!.size, size);
    const head = (await t.store.head(key))!;
    assert.equal(head.size, size);
    assert.deepEqual(head.customMetadata, { label: "kept" });
    const raw = (await t.raw.get(key))!;
    assert.equal(raw.size, storedSize(size));
    assert.equal(plaintextSize(raw.size), size);
    assert.equal(raw.customMetadata!["senlo-org"], "org-1");
    const read = (await t.store.get(key))!;
    assert.deepEqual(new Uint8Array(await read.arrayBuffer()), value);
  }
  assert.throws(() => plaintextSize(SEGMENT_BYTES + 16 + 8), ObjectEncryptionError);
});

test("stored bytes do not contain the plaintext", async (context) => {
  const t = await setup();
  context.after(t.dispose);
  const marker = "canary-object-plaintext-5813 ".repeat(5000);
  await t.store.put("originals/marker", marker, { customMetadata: org });
  const raw = new TextDecoder("latin1").decode(
    await (await t.raw.get("originals/marker"))!.arrayBuffer(),
  );
  assert.ok(!raw.includes("canary-object-plaintext-5813"));
  assert.equal(await (await t.store.get("originals/marker"))!.text(), marker);
});

test("ranged reads return exact plaintext slices", async (context) => {
  const t = await setup();
  context.after(t.dispose);
  const value = bytes(3 * SEGMENT_BYTES + 777);
  await t.store.put("originals/range", value, { customMetadata: org });
  for (const [offset, length] of [
    [0, 1],
    [0, value.length],
    [SEGMENT_BYTES - 3, 7],
    [SEGMENT_BYTES, SEGMENT_BYTES],
    [2 * SEGMENT_BYTES + 100, SEGMENT_BYTES + 677],
    [value.length - 1, 1],
    [value.length, 0],
  ] as const) {
    const read = (await t.store.get("originals/range", { range: { offset, length } }))!;
    assert.deepEqual(read.range, { offset, length });
    assert.equal(read.size, value.length);
    assert.deepEqual(
      new Uint8Array(await read.arrayBuffer()),
      value.subarray(offset, offset + length),
    );
  }
  await assert.rejects(
    t.store.get("originals/range", { range: { offset: value.length - 1, length: 2 } }),
    ObjectEncryptionError,
  );
  await assert.rejects(
    t.store.get("originals/range", { range: { suffix: 4 } }),
    ObjectEncryptionError,
  );
});

async function drain(stream: ReadableStream<Uint8Array>) {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

test("streamed reads decrypt segment by segment, whole or ranged, and fail on damage", async (context) => {
  const t = await setup(true);
  context.after(t.dispose);
  for (const size of [0, 1, SEGMENT_BYTES, 3 * SEGMENT_BYTES + 777]) {
    const key = `attachments/stream-${size}`,
      value = bytes(size, size);
    await t.store.put(key, value, { customMetadata: org });
    const whole = (await streamStoredFile(t.store, key))!;
    assert.equal(whole.size, size);
    assert.equal(whole.authenticated, true);
    assert.equal(whole.range, null);
    assert.deepEqual(await drain(whole.body), value);
  }
  const value = bytes(3 * SEGMENT_BYTES + 777);
  await t.store.put("originals/stream", value, { customMetadata: org });
  for (const [offset, length] of [
    [0, 1],
    [SEGMENT_BYTES - 3, 7],
    [SEGMENT_BYTES, SEGMENT_BYTES],
    [2 * SEGMENT_BYTES + 100, SEGMENT_BYTES + 677],
    [value.length - 1, 1],
  ] as const) {
    const read = (await streamStoredFile(t.store, "originals/stream", { offset, length }))!;
    assert.deepEqual(read.range, { offset, length });
    assert.deepEqual(await drain(read.body), value.subarray(offset, offset + length));
  }
  await assert.rejects(
    streamStoredFile(t.store, "originals/stream", { offset: value.length - 1, length: 2 }),
    ObjectEncryptionError,
  );
  assert.equal(await streamStoredFile(t.store, "originals/missing"), null);
  // A flipped bit in the last segment errors the stream after earlier segments.
  const raw = (await t.raw.get("originals/stream"))!;
  const stored = new Uint8Array(await raw.arrayBuffer());
  stored[stored.length - 1]! ^= 1;
  await t.raw.put("originals/flipped", stored, { customMetadata: raw.customMetadata });
  const flipped = (await streamStoredFile(t.store, "originals/flipped"))!;
  await assert.rejects(drain(flipped.body));
  // The strict store refuses an unencrypted file; a plain bucket streams it unauthenticated.
  await t.raw.put("attachments/plain", bytes(10));
  await assert.rejects(streamStoredFile(t.store, "attachments/plain"), ObjectEncryptionError);
  const plain = (await streamStoredFile(t.raw, "attachments/plain", { offset: 2, length: 3 }))!;
  assert.equal(plain.authenticated, false);
  assert.equal(plain.range, null);
  assert.deepEqual(await drain(plain.body), bytes(10));
});

test("changed headers, moved objects and reordered segments fail to open", async (context) => {
  const t = await setup();
  context.after(t.dispose);
  const value = bytes(2 * SEGMENT_BYTES + 9);
  await t.store.put("attachments/source", value, { customMetadata: org });
  await t.store.put("attachments/other-org", bytes(1), {
    customMetadata: { "senlo-org": "org-2" },
  });
  const raw = (await t.raw.get("attachments/source"))!;
  const stored = new Uint8Array(await raw.arrayBuffer()),
    metadata = raw.customMetadata!;
  const variants: [string, Uint8Array, Record<string, string>][] = [
    ["attachments/moved", stored, metadata],
    ["attachments/org", stored, { ...metadata, "senlo-org": "org-2" }],
    ["attachments/salt", stored, { ...metadata, "senlo-salt": btoa("x".repeat(32)) }],
    ["attachments/version", stored, { ...metadata, "senlo-key": "2" }],
    ["attachments/format", stored, { ...metadata, "senlo-enc": "9" }],
    [
      "attachments/swapped",
      new Uint8Array([
        ...stored.subarray(SEGMENT_BYTES + 16, 2 * (SEGMENT_BYTES + 16)),
        ...stored.subarray(0, SEGMENT_BYTES + 16),
        ...stored.subarray(2 * (SEGMENT_BYTES + 16)),
      ]),
      metadata,
    ],
    ["attachments/cut", stored.subarray(0, stored.length - 3), metadata],
  ];
  for (const [key, body, customMetadata] of variants) {
    await t.raw.put(key, body, { customMetadata });
    await assert.rejects(t.store.get(key), ObjectEncryptionError, key);
  }
  // Truncation at a segment boundary opens shorter; callers' D1 size checks refuse it.
  await t.raw.put("attachments/boundary", stored.subarray(0, 2 * (SEGMENT_BYTES + 16)), {
    customMetadata: metadata,
  });
  assert.equal((await t.store.head("attachments/boundary"))!.size, 2 * SEGMENT_BYTES);
});

test("checksums are checked against the plaintext", async (context) => {
  const t = await setup();
  context.after(t.dispose);
  const value = bytes(100);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", value));
  const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  assert.equal(
    (await t.store.put("attachments/checked", value, { customMetadata: org, sha256: hex }))!.size,
    100,
  );
  await assert.rejects(
    t.store.put("attachments/wrong", value, { customMetadata: org, sha256: "00".repeat(32) }),
    ObjectEncryptionError,
  );
  assert.equal(await t.raw.head("attachments/wrong"), null);
});

test("multipart parts map to whole segments and read back across part boundaries", async (context) => {
  const t = await setup();
  context.after(t.dispose);
  const value = bytes(MULTIPART_PART_BYTES + 100_000, 7);
  const upload = await t.store.createMultipartUpload("mail-import-v2/sealed/obj/attempt", {
    customMetadata: org,
  });
  const parts = [
    await upload.uploadPart(1, value.subarray(0, MULTIPART_PART_BYTES)),
    await upload.uploadPart(2, value.subarray(MULTIPART_PART_BYTES)),
  ];
  await upload.complete(parts);
  const head = (await t.store.head("mail-import-v2/sealed/obj/attempt"))!;
  assert.equal(head.size, value.length);
  const offset = MULTIPART_PART_BYTES - 50;
  const read = (await t.store.get("mail-import-v2/sealed/obj/attempt", {
    range: { offset, length: 200 },
  }))!;
  assert.deepEqual(new Uint8Array(await read.arrayBuffer()), value.subarray(offset, offset + 200));
  const whole = (await t.store.get("mail-import-v2/sealed/obj/attempt"))!;
  assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), value);
  const other = await t.store.createMultipartUpload("mail-import-v2/sealed/obj/oversize", {
    customMetadata: org,
  });
  await assert.rejects(other.uploadPart(1, bytes(MULTIPART_PART_BYTES + 1)), ObjectEncryptionError);
  // A resumed upload cannot know its header, so it can only be aborted.
  const resumed = t.store.resumeMultipartUpload(other.key, other.uploadId);
  await assert.rejects(resumed.uploadPart(1, bytes(1)), ObjectEncryptionError);
  await assert.rejects(resumed.complete([]), ObjectEncryptionError);
  await resumed.abort();
});

test("strict stores refuse unencrypted objects and writes without a workspace", async (context) => {
  const t = await setup(true);
  context.after(t.dispose);
  await t.raw.put("attachments/legacy", "plain");
  await assert.rejects(t.store.get("attachments/legacy"), ObjectEncryptionError);
  await assert.rejects(t.store.head("attachments/legacy"), ObjectEncryptionError);
  await assert.rejects(t.store.put("attachments/no-org", "plain"), ObjectEncryptionError);
  const lenient = encryptedObjectStore(t.raw, t.keys.port, { strict: false });
  assert.equal(await (await lenient.get("attachments/legacy"))!.text(), "plain");
  await lenient.put("attachments/lenient", "plain");
  assert.equal(await (await t.raw.get("attachments/lenient"))!.text(), "plain");
});

test("objects keep opening after the workspace key rotates", async (context) => {
  const t = await setup();
  context.after(t.dispose);
  await t.store.put("attachments/v1", "first", { customMetadata: org });
  t.keys.rotate("org-1", 2);
  await t.store.put("attachments/v2", "second", { customMetadata: org });
  assert.equal((await t.raw.head("attachments/v1"))!.customMetadata!["senlo-key"], "1");
  assert.equal((await t.raw.head("attachments/v2"))!.customMetadata!["senlo-key"], "2");
  assert.equal(await (await t.store.get("attachments/v1"))!.text(), "first");
  assert.equal(await (await t.store.get("attachments/v2"))!.text(), "second");
});
