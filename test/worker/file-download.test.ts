import assert from "node:assert/strict";
import { test } from "node:test";
import { parseByteRange, verifiedStream } from "../../src/worker/file-download.ts";

test("one byte range is parsed; several or malformed ranges serve the whole file", () => {
  assert.deepEqual(parseByteRange("bytes=0-9", 100), { offset: 0, length: 10 });
  assert.deepEqual(parseByteRange("bytes=90-", 100), { offset: 90, length: 10 });
  assert.deepEqual(parseByteRange("bytes=90-500", 100), { offset: 90, length: 10 });
  assert.deepEqual(parseByteRange("bytes=-10", 100), { offset: 90, length: 10 });
  assert.deepEqual(parseByteRange("bytes=-500", 100), { offset: 0, length: 100 });
  assert.equal(parseByteRange("bytes=100-", 100), "unsatisfiable");
  assert.equal(parseByteRange("bytes=-0", 100), "unsatisfiable");
  for (const header of ["bytes=9-0", "bytes=0-1,5-6", "items=0-1", "bytes=-", "bytes=a-b"])
    assert.equal(parseByteRange(header, 100), null, header);
  assert.equal(parseByteRange("bytes=-5", 0), null);
});

test("a verified stream errors at its end unless it is exactly the recorded file", async () => {
  const bytes = new TextEncoder().encode("exact stored bytes");
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const read = (body: Uint8Array, size = bytes.length, sha = digest) =>
    new Response(
      new Blob([new Uint8Array(body)]).stream().pipeThrough(verifiedStream(size, sha)),
    ).arrayBuffer();
  assert.deepEqual(new Uint8Array(await read(bytes)), bytes);
  await assert.rejects(read(bytes.map((value) => value ^ 1)));
  await assert.rejects(read(bytes.subarray(1)));
  await assert.rejects(read(bytes, bytes.length - 1));
});
