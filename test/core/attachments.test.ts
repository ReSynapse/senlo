import assert from "node:assert/strict";
import { test } from "node:test";
import { createApiClient } from "../../src/core/api/client.ts";
import { ATTACHMENT_METADATA_HEADER } from "../../src/core/contracts/attachments.ts";
import { AttachmentsModel } from "../../src/core/models/attachments.ts";
import { displayFileName } from "../../src/core/mail-file-metadata.ts";

const file = {
  id: "file",
  filename: "note.txt",
  type: "text/plain",
  size: 1,
  disposition: "attachment",
  contentId: null,
};
const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const tick = () => new Promise<void>((done) => setImmediate(done));
function latch<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

test("late private file lists and downloads are discarded after a workspace change", async () => {
  const pending = latch<Response>(),
    download = latch<Response>();
  const model = new AttachmentsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: async (url) => {
        if (String(url).endsWith("/old/attachments")) return pending.promise;
        if (String(url).endsWith("/new/attachments/file/content")) return download.promise;
        return json({ attachments: [file] });
      },
    }),
  );
  try {
    model.setContext("alice:first", "old");
    model.setContext("alice:second", "new");
    await tick();
    pending.resolve(json({ attachments: [{ ...file, filename: "old-private.txt" }] }));
    await tick();
    assert.equal(model.files.peek()[0]!.filename, "note.txt");
    const read = model.read("file");
    model.setContext(null, null);
    download.resolve(new Response(Uint8Array.of(97)));
    assert.equal(await read, null);
    assert.deepEqual(model.files.peek(), []);
    assert.equal(model.busy.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});
test("file selection cannot upload into a new workspace after its bytes finish reading", async () => {
  const selected = latch<{ filename: string; type: string; content: Uint8Array }>();
  const writes: string[] = [];
  const model = new AttachmentsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: async (url, init) => {
        if (init?.method === "POST") writes.push(String(url));
        return json({ attachments: [] });
      },
    }),
  );
  try {
    model.setContext("alice:first", "draft");
    await tick();
    const upload = model.uploadFile(() => selected.promise);
    assert.equal(model.busy.peek(), true);
    model.setContext("alice:second", "other");
    selected.resolve({ filename: "private.txt", type: "text/plain", content: Uint8Array.of(97) });
    assert.equal(await upload, false);
    assert.deepEqual(writes, []);
    assert.equal(model.notice.peek(), "");
  } finally {
    model[Symbol.dispose]();
  }
});
test("confirmed upload survives a failed list refresh; retry only re-reads files", async () => {
  let writes = 0,
    lists = 0;
  const model = new AttachmentsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: async (_, init) => {
        if (init?.method === "POST") {
          writes++;
          return json({ attachment: file }, 201);
        }
        lists++;
        if (lists === 2)
          return json({ error: { code: "unavailable", message: "Try refreshing files." } }, 503);
        return json({ attachments: lists === 1 ? [] : [file] });
      },
    }),
  );
  try {
    model.setContext("alice:first", "draft");
    await tick();
    assert.equal(
      await model.upload({ filename: "note.txt", type: "text/plain", content: Uint8Array.of(97) }),
      true,
    );
    assert.equal(model.notice.peek(), "File attached to this draft.");
    assert.equal(model.status.peek(), "error");
    assert.equal(await model.reload(), true);
    assert.equal(writes, 1);
    assert.equal(model.files.peek()[0]!.id, "file");
  } finally {
    model[Symbol.dispose]();
  }
});

test("a lost upload receipt requires a fresh file list before another mutation", async () => {
  let writes = 0;
  const model = new AttachmentsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: async (_, init) => {
        if (init?.method === "POST") {
          writes++;
          throw new TypeError("Connection interrupted after commit");
        }
        return json({ attachments: writes ? [file] : [] });
      },
    }),
  );
  try {
    model.setContext("alice:first", "draft");
    await tick();
    const input = { filename: "note.txt", type: "text/plain", content: Uint8Array.of(97) };
    assert.equal(await model.upload(input), false);
    assert.equal(model.status.peek(), "error");
    assert.equal(await model.upload(input), false);
    assert.equal(writes, 1);
    assert.match(model.notice.peek(), /Refresh files before retrying/);
    assert.equal(await model.reload(), true);
    assert.equal(model.files.peek()[0]!.id, "file");
    assert.equal(writes, 1);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a lost upload receipt can retry its exact upload ID without blind repetition", async () => {
  const uploadIds: string[] = [];
  let fail = true,
    committed = false;
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  const model = new AttachmentsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: async (_, init) => {
        if (init?.method === "POST") {
          const header = new Headers(init.headers).get(ATTACHMENT_METADATA_HEADER)!;
          uploadIds.push(JSON.parse(decodeURIComponent(header)).uploadId);
          assert.deepEqual(init.body, Uint8Array.of(97));
          committed = true;
          if (fail) throw new TypeError("Connection interrupted after commit");
          return json({ attachment: file }, 201);
        }
        return json({ attachments: committed ? [file] : [] });
      },
    }),
    () => ids.shift()!,
  );
  try {
    model.setContext("alice:first", "draft");
    await tick();
    const input = { filename: "note.txt", type: "text/plain", content: Uint8Array.of(97) };
    assert.equal(await model.upload(input), false);
    assert.equal(model.canRetryUpload.peek(), true);
    assert.match(model.notice.peek(), /Retry upload/);
    // Other writes stay blocked until the list is fresh or the retry is confirmed.
    assert.equal(await model.upload(input), false);
    assert.equal(uploadIds.length, 1);
    assert.equal(await model.retryUpload(), false);
    assert.equal(model.canRetryUpload.peek(), true);
    fail = false;
    assert.equal(await model.retryUpload(), true);
    assert.deepEqual(uploadIds, [
      "11111111-1111-4111-8111-111111111111",
      "11111111-1111-4111-8111-111111111111",
      "11111111-1111-4111-8111-111111111111",
    ]);
    assert.equal(model.canRetryUpload.peek(), false);
    assert.equal(model.status.peek(), "ready");
    assert.equal(model.notice.peek(), "File attached to this draft.");
    assert.equal(await model.retryUpload(), false);
    assert.equal(uploadIds.length, 3);

    fail = true;
    assert.equal(await model.upload(input), false);
    assert.equal(uploadIds.at(-1), "22222222-2222-4222-8222-222222222222");
    model.setContext("alice:second", "draft");
    assert.equal(model.canRetryUpload.peek(), false);
    assert.equal(await model.retryUpload(), false);
    assert.equal(uploadIds.length, 4);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a rejected upload retry is final and returns to the normal file list", async () => {
  let posts = 0;
  const model = new AttachmentsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: async (_, init) => {
        if (init?.method === "POST") {
          if (++posts === 1) throw new TypeError("Connection interrupted");
          return json({ error: { code: "conflict", message: "This file was removed." } }, 409);
        }
        return json({ attachments: [] });
      },
    }),
    () => crypto.randomUUID(),
  );
  try {
    model.setContext("alice:first", "draft");
    await tick();
    assert.equal(
      await model.upload({ filename: "note.txt", type: "text/plain", content: Uint8Array.of(97) }),
      false,
    );
    assert.equal(await model.reload(), true);
    assert.match(model.notice.peek(), /If the file is missing, retry the upload/);
    assert.equal(model.canRetryUpload.peek(), true);
    assert.equal(await model.retryUpload(), false);
    assert.equal(model.canRetryUpload.peek(), false);
    assert.equal(model.error.peek(), "This file was removed.");
    assert.equal(model.status.peek(), "ready");
  } finally {
    model[Symbol.dispose]();
  }
});

test("original MIME download preserves bytes and discards a late receipt after workspace replacement", async () => {
  const pending = latch<Response>();
  let delayed = false;
  const bytes = new Uint8Array([0, 255, 13, 10, 128]);
  const model = new AttachmentsModel(
    createApiClient({
      baseUrl: "https://app.test",
      fetch: async (url) =>
        String(url).endsWith("/original")
          ? delayed
            ? pending.promise
            : new Response(bytes)
          : json({ attachments: [] }),
    }),
  );
  try {
    model.setContext("owner:first", "mail");
    await tick();
    assert.deepEqual(await model.readOriginal(), bytes);
    delayed = true;
    const download = model.readOriginal();
    model.setContext("owner:second", "other");
    model.setContext("owner:first", "mail");
    pending.resolve(new Response(bytes));
    assert.equal(await download, null);
    assert.equal(model.busy.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("received filenames drop bidi reordering controls for display and saving only", () => {
  assert.equal(displayFileName("invoice‮fdp.exe"), "invoicefdp.exe");
  assert.equal(displayFileName("⁧report⁩.pdf"), "report.pdf");
  assert.equal(displayFileName("‮‬"), "attachment.bin");
  assert.equal(displayFileName("تقرير.pdf"), "تقرير.pdf");
});

test("received names without an extension take one from their type", () => {
  assert.equal(displayFileName("attachment", "application/pdf"), "attachment.pdf");
  assert.equal(displayFileName("scan.PDF", "application/pdf"), "scan.PDF");
  assert.equal(displayFileName("notes", "application/x-unknown"), "notes");
  assert.equal(displayFileName("a".repeat(253), "image/png"), "a".repeat(253));
});
