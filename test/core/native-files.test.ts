import { MAX_ATTACHMENT_BYTES } from "../../src/core/contracts/attachments.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import { AttachmentsModel } from "../../src/core/models/attachments.ts";
import { cacheNativeSelection, stagedFilename } from "../../apps/mobile/src/native-file-safety.ts";
import {
  NativeFilesModel,
  type NativeFilesPort,
  type NativeSelectedFile,
  type NativeSharedFile,
} from "../../src/core/models/native-files.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const tick = () => new Promise<void>((done) => setImmediate(done));
const file = {
  id: "file",
  filename: "proof.bin",
  type: "application/octet-stream",
  size: 3,
  disposition: "attachment",
  contentId: null,
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
async function fixture(
  port?: Partial<NativeFilesPort>,
  mode: "normal" | "lost" | "refresh-fails" = "normal",
) {
  let uploads = 0,
    reads = 0,
    selectedDisposals = 0,
    stagedDisposals = 0,
    shares = 0,
    failList = false;
  const selected: NativeSelectedFile = {
    filename: file.filename,
    type: file.type,
    size: 3,
    async read() {
      reads++;
      return Uint8Array.of(0, 1, 255);
    },
    async dispose() {
      selectedDisposals++;
    },
  };
  const staged: NativeSharedFile = {
    async share(isCurrent) {
      if (isCurrent()) shares++;
    },
    async dispose() {
      stagedDisposals++;
    },
  };
  let stagedContent: string | Uint8Array | undefined;
  const files = new AttachmentsModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        if (String(url).endsWith("/original")) return new Response(new Uint8Array([0, 1, 255]));
        if (init?.method === "POST") {
          uploads++;
          failList = mode === "refresh-fails";
          return mode === "lost"
            ? json({ error: { code: "unavailable", message: "Receipt unavailable." } }, 503)
            : json({ attachment: file }, 201);
        }
        if (String(url).endsWith("/file/content")) return new Response(new Uint8Array([0, 1, 255]));
        if (failList) {
          failList = false;
          return json({ error: { code: "unavailable", message: "List unavailable." } }, 503);
        }
        return json({ attachments: uploads ? [file] : [] });
      },
    }),
  );
  const editable = signal(true),
    actions = new NativeFilesModel(
      files,
      {
        pick: async () => selected,
        stage: async (_name, content) => {
          stagedContent = content;
          return staged;
        },
        ...port,
      },
      editable,
    );
  files.setContext("owner:workspace", "draft");
  await tick();
  return {
    files,
    actions,
    editable,
    selected,
    staged,
    counts: () => ({ uploads, reads, selectedDisposals, stagedDisposals, shares }),
    content: () => stagedContent,
    dispose() {
      actions[Symbol.dispose]();
      files[Symbol.dispose]();
    },
  };
}

test("native file round-trip preserves opaque bytes and disposes picked/shared handles", async () => {
  const f = await fixture();
  try {
    assert.equal(await f.actions.pick(), true);
    assert.equal(f.files.files.peek()[0]?.filename, "proof.bin");
    assert.equal(await f.actions.share("file"), true);
    assert.deepEqual(f.content(), new Uint8Array([0, 1, 255]));
    assert.deepEqual(f.counts(), {
      uploads: 1,
      reads: 1,
      selectedDisposals: 1,
      stagedDisposals: 1,
      shares: 1,
    });
    assert.equal(f.actions.busy.peek(), false);
    assert.equal(JSON.stringify(f.files.files.peek()).includes("AAH/"), false);
  } finally {
    f.dispose();
  }
});
test("native picker cancellation makes no upload and leaves a clear receipt", async () => {
  const f = await fixture({ pick: async () => null });
  try {
    assert.equal(await f.actions.pick(), false);
    assert.equal(f.counts().uploads, 0);
    assert.match(f.actions.notice.peek(), /cancelled/);
  } finally {
    f.dispose();
  }
});
test("native original-message sharing preserves complete binary bytes", async () => {
  const f = await fixture();
  try {
    await f.actions.shareOriginal();
    assert.deepEqual(f.content(), new Uint8Array([0, 1, 255]));
    assert.equal(f.counts().shares, 1);
    assert.equal(f.counts().stagedDisposals, 1);
  } finally {
    f.dispose();
  }
});
test("a late picker from an old workspace is cleaned without reading or uploading", async () => {
  const picked = deferred<NativeSelectedFile | null>(),
    f = await fixture({ pick: () => picked.promise });
  try {
    const pending = f.actions.pick();
    assert.equal(f.actions.busy.peek(), true);
    f.files.setContext("other:workspace", "other");
    picked.resolve(f.selected);
    assert.equal(await pending, false);
    assert.equal(f.counts().uploads, 0);
    assert.equal(f.counts().reads, 0);
    assert.ok(f.counts().selectedDisposals >= 1);
    assert.equal(f.actions.notice.peek(), "");
  } finally {
    f.dispose();
  }
});
test("a selected file finishing after context cancellation cannot upload", async () => {
  const read = deferred<Uint8Array>(),
    f = await fixture();
  try {
    f.selected.read = () => read.promise;
    const pending = f.actions.pick();
    await tick();
    f.files.setContext(null, null);
    read.resolve(Uint8Array.of(0, 1, 255));
    assert.equal(await pending, false);
    assert.equal(f.counts().uploads, 0);
    assert.ok(f.counts().selectedDisposals >= 1);
    assert.equal(f.actions.error.peek(), null);
  } finally {
    f.dispose();
  }
});
test("an obsolete staged download is disposed before sharing", async () => {
  const stage = deferred<NativeSharedFile>(),
    f = await fixture({ stage: () => stage.promise });
  try {
    const pending = f.actions.share("file");
    await tick();
    f.files.setContext("other:workspace", "other");
    stage.resolve(f.staged);
    assert.equal(await pending, false);
    assert.equal(f.counts().shares, 0);
    assert.ok(f.counts().stagedDisposals >= 1);
  } finally {
    f.dispose();
  }
});
test("a share availability await rechecks context before opening a native sheet", async () => {
  const ready = deferred<void>();
  let opens = 0;
  const f = await fixture({
    stage: async () => ({
      dispose: async () => {},
      share: async (isCurrent) => {
        await ready.promise;
        if (isCurrent()) opens++;
      },
    }),
  });
  try {
    const pending = f.actions.share("file");
    await tick();
    f.files.setContext(null, null);
    ready.resolve();
    assert.equal(await pending, false);
    assert.equal(opens, 0);
  } finally {
    f.dispose();
  }
});
test("unknown upload receipts require refresh and never cause an automatic second upload", async () => {
  const f = await fixture(undefined, "lost");
  try {
    assert.equal(await f.actions.pick(), false);
    assert.equal(f.files.status.peek(), "error");
    assert.equal(f.counts().uploads, 1);
    assert.equal(await f.actions.pick(), false);
    assert.equal(f.counts().uploads, 1);
    await f.files.reload();
    assert.equal(f.files.status.peek(), "ready");
    assert.equal(f.counts().uploads, 1);
  } finally {
    f.dispose();
  }
});
test("confirmed upload remains visible as confirmed after its refresh fails", async () => {
  const f = await fixture(undefined, "refresh-fails");
  try {
    assert.equal(await f.actions.pick(), true);
    assert.equal(f.files.status.peek(), "error");
    assert.match(f.files.notice.peek(), /attached/);
    await f.files.reload();
    assert.equal(f.files.files.peek().length, 1);
    assert.equal(f.counts().uploads, 1);
  } finally {
    f.dispose();
  }
});
test("native failed attachment and original reads do not report sharing success", async () => {
  const f = await fixture();
  try {
    f.files.read = async () => null;
    f.files.readOriginal = async () => null;
    assert.equal(await f.actions.share("file"), false);
    assert.equal(await f.actions.shareOriginal(), false);
    assert.equal(f.counts().shares, 0);
    assert.equal(f.counts().stagedDisposals, 0);
    assert.equal(f.actions.notice.peek(), "");
  } finally {
    f.dispose();
  }
});
test("native cleanup failure reports an unsuccessful action even after confirmed upload", async () => {
  const f = await fixture();
  try {
    f.selected.dispose = async () => {
      throw new Error("Cache unavailable");
    };
    assert.equal(await f.actions.pick(), false);
    assert.equal(f.counts().uploads, 1);
    assert.match(f.files.notice.peek(), /attached/);
    assert.match(f.actions.error.peek()!, /temporary file could not be removed/);
    assert.equal(f.actions.busy.peek(), false);
  } finally {
    f.dispose();
  }
});
test("native staging preserves normal names and replaces reserved directory components", () => {
  for (const name of [".", "..", "../escape.bin", "a/b", "a\\b", "a\0b"])
    assert.equal(stagedFilename(name), "attachment.bin");
  for (const name of ["report.pdf", ".hidden", "Résumé proof.bin"])
    assert.equal(stagedFilename(name), name);
});
test("native selection checks actual size before a second copy and still removes picker cache", async () => {
  for (const size of [MAX_ATTACHMENT_BYTES + 1, -1, NaN]) {
    const calls: string[] = [];
    await assert.rejects(
      () =>
        cacheNativeSelection({
          size,
          copy() {
            calls.push("copy");
          },
          removePickerCopy() {
            calls.push("picker cleanup");
          },
          removePrivateCopy() {
            calls.push("private cleanup");
          },
        }),
      /25 MiB|size could not be verified/,
    );
    assert.deepEqual(calls, ["picker cleanup", "private cleanup"]);
  }
});
test("picker-cache deletion failure disposes the private copy before its handle escapes", async () => {
  const calls: string[] = [];
  await assert.rejects(
    () =>
      cacheNativeSelection({
        size: 3,
        copy() {
          calls.push("copy");
          return "private handle";
        },
        removePickerCopy() {
          calls.push("picker cleanup");
          throw new Error("Picker cache locked");
        },
        removePrivateCopy() {
          calls.push("private cleanup");
        },
      }),
    /Picker cache locked/,
  );
  assert.deepEqual(calls, ["copy", "picker cleanup", "private cleanup"]);
});
test("oversized or changed files fail before uploading and are cleaned", async () => {
  const f = await fixture();
  try {
    f.selected.size = MAX_ATTACHMENT_BYTES + 1;
    await f.actions.pick();
    assert.equal(f.counts().reads, 0);
    assert.equal(f.counts().uploads, 0);
    assert.match(f.actions.error.peek()!, /25 MiB/);
    f.selected.size = 2;
    await f.actions.pick();
    assert.equal(f.counts().uploads, 0);
    assert.match(f.files.error.peek()!, /changed/);
    assert.ok(f.counts().selectedDisposals >= 2);
  } finally {
    f.dispose();
  }
});

test("native attachment selection awaits asynchronous copy before cache cleanup or handle admission", async () => {
  let finish!: () => void;
  const copying = new Promise<void>((resolve) => (finish = resolve)),
    calls: string[] = [];
  let admitted = false;
  const selected = cacheNativeSelection({
    size: 3,
    async copy() {
      calls.push("copy-start");
      await copying;
      calls.push("copy-settled");
      return "owned-file";
    },
    removePickerCopy() {
      calls.push("picker-cleanup");
    },
    removePrivateCopy() {
      calls.push("private-cleanup");
    },
  }).then((result) => {
    admitted = true;
    return result;
  });
  await Promise.resolve();
  assert.equal(admitted, false);
  assert.deepEqual(calls, ["copy-start"]);
  finish();
  assert.equal(await selected, "owned-file");
  assert.deepEqual(calls, ["copy-start", "copy-settled", "picker-cleanup"]);
});

test("failed asynchronous attachment copy cleans only after it settles and never exposes a handle", async () => {
  let reject!: (error: Error) => void;
  const copying = new Promise<never>((_, fail) => (reject = fail)),
    calls: string[] = [];
  const selected = cacheNativeSelection({
    size: 3,
    async copy() {
      calls.push("copy-start");
      await copying;
      return "unreachable";
    },
    removePickerCopy() {
      calls.push("picker-cleanup");
    },
    removePrivateCopy() {
      calls.push("private-cleanup");
    },
  });
  const rejected = assert.rejects(selected, /Synthetic asynchronous copy failure/);
  await Promise.resolve();
  assert.deepEqual(calls, ["copy-start"]);
  reject(new Error("Synthetic asynchronous copy failure"));
  await rejected;
  assert.deepEqual(calls, ["copy-start", "picker-cleanup", "private-cleanup"]);
});

for (const action of ["attachment"] as const) {
  for (const boundary of ["current", "replacement", "disposal"] as const) {
    for (const outcome of ["success", "failure"] as const) {
      test(`${action} sharing keeps its temporary file until ${outcome} settles after ${boundary}`, async () => {
        const started = deferred<void>(),
          finish = deferred<void>(),
          events: string[] = [];
        let disposals = 0,
          currentAtStart: boolean | null = null,
          disposed = false;
        const f = await fixture({
          stage: async () => ({
            async share(isCurrent) {
              currentAtStart = isCurrent();
              events.push("share-start");
              started.resolve();
              await finish.promise;
              events.push("share-settled");
              if (outcome === "failure") throw new Error("Synthetic native sharing failure");
            },
            async dispose() {
              disposals++;
              events.push("dispose");
            },
          }),
        });
        let pending: Promise<boolean> | undefined;
        try {
          pending = action === "attachment" ? f.actions.share("file") : f.actions.shareOriginal();
          await started.promise;
          assert.equal(currentAtStart, true);
          assert.equal(f.actions.busy.peek(), true);
          if (boundary === "replacement") f.files.setContext("other:workspace", "other-message");
          if (boundary === "disposal") {
            f.dispose();
            disposed = true;
          }
          assert.equal(disposals, 0, "a live native sharing promise still owns its file");
          assert.deepEqual(events, ["share-start"]);
          finish.resolve();
          assert.equal(await pending, boundary === "current" && outcome === "success");
          assert.equal(disposals, 1);
          assert.deepEqual(events, ["share-start", "share-settled", "dispose"]);
          assert.equal(f.actions.busy.peek(), false);
          if (boundary !== "current") {
            assert.equal(f.actions.notice.peek(), "");
            assert.equal(f.actions.error.peek(), null);
          } else if (outcome === "failure") {
            assert.equal(f.actions.notice.peek(), "");
            assert.notEqual(f.actions.error.peek(), null);
          } else {
            assert.match(f.actions.notice.peek(), /sharing finished/i);
            assert.equal(f.actions.error.peek(), null);
          }
        } finally {
          finish.resolve();
          await pending;
          if (!disposed) f.dispose();
        }
      });
    }
  }
}

for (const action of ["attachment"] as const) {
  for (const boundary of ["replacement", "disposal"] as const) {
    test(`${action} staging after ${boundary} disposes its late file once without starting sharing`, async () => {
      const started = deferred<void>(),
        stage = deferred<NativeSharedFile>();
      let shares = 0,
        disposals = 0,
        disposed = false;
      const handle: NativeSharedFile = {
          async share() {
            shares++;
          },
          async dispose() {
            disposals++;
          },
        },
        f = await fixture({
          stage: async () => {
            started.resolve();
            return stage.promise;
          },
        });
      let pending: Promise<boolean> | undefined;
      try {
        pending = action === "attachment" ? f.actions.share("file") : f.actions.shareOriginal();
        await started.promise;
        if (boundary === "replacement") f.files.setContext("other:workspace", "other-message");
        else {
          f.dispose();
          disposed = true;
        }
        assert.equal(disposals, 0);
        stage.resolve(handle);
        assert.equal(await pending, false);
        assert.equal(shares, 0);
        assert.equal(disposals, 1);
        assert.equal(f.actions.notice.peek(), "");
        assert.equal(f.actions.error.peek(), null);
      } finally {
        stage.resolve(handle);
        await pending;
        if (!disposed) f.dispose();
      }
    });
  }
}

test("an old share completion cannot clear the new workspace's active share or dispose its file", async () => {
  const started = [deferred<void>(), deferred<void>()],
    finish = [deferred<void>(), deferred<void>()],
    disposals = [0, 0];
  let staged = 0;
  const f = await fixture({
    stage: async () => {
      const index = staged++;
      return {
        async share() {
          started[index]!.resolve();
          await finish[index]!.promise;
        },
        async dispose() {
          disposals[index] = disposals[index]! + 1;
        },
      };
    },
  });
  let oldShare: Promise<boolean> | undefined, newShare: Promise<boolean> | undefined;
  try {
    oldShare = f.actions.share("file");
    await started[0]!.promise;
    f.files.setContext("other:workspace", "other-message");
    await tick();
    newShare = f.actions.share("file");
    await started[1]!.promise;
    assert.equal(f.actions.busy.peek(), true);
    assert.deepEqual(disposals, [0, 0]);
    finish[0]!.resolve();
    assert.equal(await oldShare, false);
    assert.deepEqual(disposals, [1, 0]);
    assert.equal(f.actions.busy.peek(), true);
    assert.equal(f.actions.notice.peek(), "");
    assert.equal(f.actions.error.peek(), null);
    finish[1]!.resolve();
    assert.equal(await newShare, true);
    assert.deepEqual(disposals, [1, 1]);
    assert.equal(f.actions.busy.peek(), false);
    assert.match(f.actions.notice.peek(), /sharing finished/i);
  } finally {
    finish[0]!.resolve();
    finish[1]!.resolve();
    await oldShare;
    await newShare;
    f.dispose();
  }
});

test("retained callbacks on a disposed file model start no picker, private read or staging", async () => {
  let picks = 0,
    reads = 0,
    originals = 0,
    stages = 0;
  const f = await fixture({
    pick: async () => {
      picks++;
      return null;
    },
    stage: async () => {
      stages++;
      return { async share() {}, async dispose() {} };
    },
  });
  const read = f.files.read,
    readOriginal = f.files.readOriginal,
    pick = f.actions.pick,
    share = f.actions.share,
    shareOriginal = f.actions.shareOriginal;
  f.files.read = (id) => {
    reads++;
    return read(id);
  };
  f.files.readOriginal = () => {
    originals++;
    return readOriginal();
  };
  f.actions[Symbol.dispose]();
  try {
    assert.equal(f.files.context.peek(), "owner:workspace");
    assert.equal(f.files.messageId.peek(), "draft");
    assert.equal(await pick(), false);
    assert.equal(await share("file"), false);
    assert.equal(await shareOriginal(), false);
    assert.deepEqual(
      { picks, reads, originals, stages },
      { picks: 0, reads: 0, originals: 0, stages: 0 },
    );
    assert.equal(f.actions.busy.peek(), false);
    assert.equal(f.actions.notice.peek(), "");
    assert.equal(f.actions.error.peek(), null);
  } finally {
    f.files[Symbol.dispose]();
  }
});
