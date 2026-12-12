import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import {
  ComposerModel,
  type ComposerMail,
  type DraftRecoveryStore,
} from "../../src/core/models/composer.ts";
import { draftInput, mailSchema, type Mail } from "../../src/core/contracts/mail.ts";
import type { PendingSendIntent } from "../../src/core/models/send-intents.ts";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const input = {
  mailboxId: "box",
  to: "recipient@example.test",
  cc: "",
  bcc: "hidden@example.test",
  subject: "One thought",
  text: "Original thought",
  replyToId: null,
};
const message = (body: ReturnType<typeof draftInput.parse> = input, id = uuid(900)) =>
  mailSchema.parse({
    ...body,
    id,
    from: "owner@example.test",
    senderName: "Owner",
    folder: "drafts",
    originFolder: "drafts",
    unread: false,
    starred: false,
    categoryId: null,
    confidence: null,
    classificationModel: null,
    receivedAt: "2026-10-29T10:00:00.000Z",
    isDemo: false,
    deliveryState: "idle",
  });
function fixture(overrides: Partial<ComposerMail> = {}, recovery?: DraftRecoveryStore) {
  const records = new Map<string, string>();
  const store = recovery ?? {
    read: (key: string) => records.get(key) ?? null,
    write: (key: string, value: string) => {
      records.set(key, value);
    },
    remove: (key: string) => {
      records.delete(key);
    },
    clear: () => records.clear(),
  };
  const mail: ComposerMail = {
    saveDraft: async (body, id) => message(draftInput.parse(body), id),
    readDraft: async () => message(),
    draftConflict: signal(false),
    creationReplayed: signal(false),
    checkDraftCreation: async () => ({ found: false }),
    cancelDraftCreation: async () => null,
    error: signal<string | null>(null),
    status: signal("ready"),
    busy: signal(false),
    ...overrides,
  };
  let sequence = 0,
    sends = 0;
  const composer = new ComposerModel(
    mail,
    store,
    {
      send: async () => {
        sends++;
        return true;
      },
      setContext: () => {},
      error: mail.error,
      ready: signal(true),
      pendingRecords: signal<PendingSendIntent[]>([]),
    },
    () => uuid(++sequence),
  );
  composer.setContext("owner:workspace");
  composer.start(input);
  return { composer, mail, store, records, ids: () => sequence, sends: () => sends };
}
const found = (requestId: string, saved: Mail | null = message()) => ({
  found: true as const,
  result: {
    creation: { requestId, state: "created" as const, mailId: uuid(900), createdAt: 1 },
    message: saved,
  },
});

test("creation identity and original input are durably readable before the first dispatch", async () => {
  const t = fixture();
  let writes = 0;
  t.mail.saveDraft = async (body, id, expected, requestId) => {
    writes++;
    const persisted = JSON.parse(t.store.read("owner:workspace")!);
    assert.equal(id, undefined);
    assert.equal(expected, undefined);
    assert.equal(persisted.creation.requestId, requestId);
    assert.deepEqual(persisted.creation.input, input);
    assert.equal(Object.isFrozen(body), true);
    return message();
  };
  try {
    assert.equal(t.composer.dirty.peek(), false);
    assert.equal(await t.composer.save(false, true), true);
    assert.equal(writes, 1);
    assert.equal(t.ids(), 1);
    assert.equal(t.sends(), 0);
    assert.equal(t.composer.pendingCreation.peek(), null);
    assert.equal(t.composer.draftId.peek(), uuid(900));
    assert.equal(t.records.size, 0);
  } finally {
    t.composer[Symbol.dispose]();
  }
});

for (const silent of [false, true])
  test(`a ${silent ? "silently lost" : "throwing"} recovery write prevents creation`, async () => {
    let writes = 0,
      refused = true,
      stored: string | null = null;
    const t = fixture(
      {
        saveDraft: async () => {
          writes++;
          return message();
        },
      },
      {
        read: () => stored,
        write: (_key, value) => {
          if (refused) {
            if (!silent) throw new Error("Storage refused");
            return;
          }
          stored = value;
        },
        remove: () => {
          stored = null;
        },
        clear: () => {},
      },
    );
    try {
      assert.equal(await t.composer.save(), false);
      assert.equal(writes, 0);
      assert.equal(t.composer.body.peek(), input.text);
      assert.match(t.composer.error.peek()!, /recovery is unavailable/);
      assert.equal(t.composer.pendingCreation.peek(), null);
      assert.equal(t.composer.canSave.peek(), true);
      refused = false;
      assert.equal(await t.composer.save(), true);
      assert.equal(writes, 1);
      assert.equal(t.ids(), 2);
    } finally {
      t.composer[Symbol.dispose]();
    }
  });

test("an unknown create survives reload and read-only adoption preserves later local text", async () => {
  const first = fixture({ saveDraft: async () => null });
  assert.equal(await first.composer.save(), false);
  first.composer.body.value = "New local text";
  assert.equal(await first.composer.save(true), false);
  assert.equal(first.ids(), 1);
  first.composer[Symbol.dispose]();
  let checks = 0,
    writes = 0;
  const next = fixture(
    {
      checkDraftCreation: async (id) => {
        checks++;
        assert.equal(id, uuid(1));
        return found(id);
      },
      saveDraft: async (body, id, expected, creationId) => {
        writes++;
        assert.equal(id, uuid(900));
        assert.equal(creationId, undefined);
        assert.deepEqual(expected, input);
        return message(draftInput.parse(body));
      },
    },
    first.store,
  );
  try {
    next.composer.resume();
    assert.equal(next.composer.body.peek(), "New local text");
    assert.equal(next.composer.pendingCreation.peek()?.requestId, uuid(1));
    assert.equal(await next.composer.checkCreation(), true);
    assert.equal(checks, 1);
    assert.equal(writes, 0);
    assert.equal(next.sends(), 0);
    assert.equal(next.composer.body.peek(), "New local text");
    assert.equal(next.composer.dirty.peek(), true);
    assert.equal(await next.composer.save(), true);
    assert.equal(writes, 1);
    assert.equal(next.ids(), 0);
  } finally {
    next.composer[Symbol.dispose]();
  }
});

test("404 enables only an explicit retry of the original save, with the same identity", async () => {
  const calls: unknown[] = [];
  const t = fixture({
    saveDraft: async (body, id, expected, requestId) => {
      calls.push({ body, id, expected, requestId });
      return calls.length === 1 ? null : message();
    },
  });
  try {
    await t.composer.save();
    t.composer.body.value = "Edited after unknown save";
    assert.equal(await t.composer.retryCreation(), false);
    assert.equal(await t.composer.checkCreation(), true);
    assert.equal(t.composer.creationState.peek(), "missing");
    assert.equal(calls.length, 1);
    assert.equal(await t.composer.retryCreation(), true);
    assert.deepEqual(calls, [
      { body: input, id: undefined, expected: undefined, requestId: uuid(1) },
      { body: input, id: undefined, expected: undefined, requestId: uuid(1) },
    ]);
    assert.equal(t.composer.body.peek(), "Edited after unknown save");
    assert.equal(t.composer.dirty.peek(), true);
    assert.equal(t.sends(), 0);
    assert.equal(t.ids(), 1);
  } finally {
    t.composer[Symbol.dispose]();
  }
});

test("cancelling a missing original save keeps current edits and requires a new explicit Save", async () => {
  let saves = 0,
    cancels = 0;
  const t = fixture({
    saveDraft: async (body, _id, _expected, requestId) => {
      saves++;
      assert.equal(requestId, uuid(saves));
      return saves === 1 ? null : message(draftInput.parse(body));
    },
    cancelDraftCreation: async (id) => {
      cancels++;
      return {
        creation: { requestId: id, state: "cancelled", mailId: null, createdAt: 1 },
        message: null,
      };
    },
  });
  try {
    await t.composer.save();
    t.composer.body.value = "Keep this new thought";
    assert.equal(t.composer.discard(), false);
    assert.equal(await t.composer.cancelCreation(), true);
    assert.equal(cancels, 1);
    assert.equal(saves, 1);
    assert.equal(t.ids(), 1);
    assert.equal(t.composer.body.peek(), "Keep this new thought");
    assert.equal(t.composer.dirty.peek(), true);
    assert.equal(await t.composer.save(), true);
    assert.equal(saves, 2);
    assert.equal(t.ids(), 2);
    assert.equal(t.sends(), 0);
  } finally {
    t.composer[Symbol.dispose]();
  }
});

test("a lost cancel reply keeps the original request and requires another check before retry", async () => {
  const t = fixture({ saveDraft: async () => null });
  try {
    await t.composer.save();
    await t.composer.checkCreation();
    assert.equal(t.composer.creationState.peek(), "missing");
    assert.equal(await t.composer.cancelCreation(), false);
    assert.equal(t.composer.creationState.peek(), "unknown");
    assert.equal(t.composer.pendingCreation.peek()?.requestId, uuid(1));
    assert.equal(await t.composer.retryCreation(), false);
  } finally {
    t.composer[Symbol.dispose]();
  }
});

test("recovery of an externally changed draft keeps the original local text and requires conflict review", async () => {
  const t = fixture({
    saveDraft: async () => null,
    checkDraftCreation: async (id) =>
      found(id, message({ ...input, text: "Peer changed the saved draft" })),
  });
  try {
    await t.composer.save();
    await t.composer.checkCreation();
    assert.equal(t.composer.pendingCreation.peek(), null);
    assert.equal(t.composer.conflict.peek(), true);
    assert.equal(t.composer.body.peek(), input.text);
    assert.equal(t.composer.dirty.peek(), true);
    assert.equal(t.composer.canSave.peek(), false);
    assert.equal(JSON.parse(t.store.read("owner:workspace")!).text, input.text);
    assert.equal(t.sends(), 0);
  } finally {
    t.composer[Symbol.dispose]();
  }
});

test("a removed accepted draft is not recreated without a separate new-draft choice", async () => {
  const t = fixture({
    saveDraft: async () => null,
    checkDraftCreation: async (id) => found(id, null),
  });
  try {
    await t.composer.save();
    assert.equal(t.composer.startNewAfterRemoval(), false);
    await t.composer.checkCreation();
    assert.equal(t.composer.creationState.peek(), "removed");
    assert.equal(t.ids(), 1);
    assert.equal(await t.composer.save(), false);
    assert.equal(t.composer.startNewAfterRemoval(), true);
    assert.equal(t.composer.pendingCreation.peek(), null);
    assert.equal(t.composer.dirty.peek(), true);
    assert.equal(t.composer.body.peek(), input.text);
    assert.equal(t.ids(), 1);
  } finally {
    t.composer[Symbol.dispose]();
  }
});

test("a replayed creation result cannot dispatch Send even when its text still matches", async () => {
  const t = fixture({ creationReplayed: signal(true) });
  try {
    assert.equal(await t.composer.save(true), false);
    assert.equal(t.composer.draftId.peek(), uuid(900));
    assert.equal(t.composer.opened.peek(), true);
    assert.equal(t.sends(), 0);
    assert.match(t.composer.notice.peek()!, /Review this draft before sending/);
  } finally {
    t.composer[Symbol.dispose]();
  }
});

for (const action of ["check", "retry", "cancel"] as const)
  test(`late ${action} creation replies cannot replace another workspace's text`, async () => {
    let finish!: (value: ReturnType<typeof found>["result"]) => void;
    const held = new Promise<ReturnType<typeof found>["result"]>((done) => {
      finish = done;
    });
    const t = fixture({ saveDraft: async () => null });
    try {
      await t.composer.save();
      await t.composer.checkCreation();
      t.mail.checkDraftCreation = async () => ({ found: true, result: await held });
      t.mail.cancelDraftCreation = async () => held;
      t.mail.saveDraft = async () => (await held).message;
      const pending =
        action === "check"
          ? t.composer.checkCreation()
          : action === "retry"
            ? t.composer.retryCreation()
            : t.composer.cancelCreation();
      t.composer.setContext("owner:other");
      t.composer.start({ ...input, text: "Other workspace" });
      finish(found(uuid(1)).result);
      assert.equal(await pending, false);
      assert.equal(t.composer.body.peek(), "Other workspace");
      assert.equal(t.composer.draftId.peek(), undefined);
      assert.equal(t.composer.pendingCreation.peek(), null);
      assert.ok(t.records.get("owner:workspace"));
    } finally {
      t.composer[Symbol.dispose]();
    }
  });

test("changed local creation recovery blocks checks instead of dispatching another identity", async () => {
  let checks = 0;
  const t = fixture({
    saveDraft: async () => null,
    checkDraftCreation: async () => {
      checks++;
      return { found: false };
    },
  });
  try {
    await t.composer.save();
    const stored = JSON.parse(t.store.read("owner:workspace")!);
    stored.creation.requestId = uuid(99);
    t.store.write("owner:workspace", JSON.stringify(stored));
    assert.equal(await t.composer.checkCreation(), false);
    assert.equal(checks, 0);
    assert.equal(t.ids(), 1);
    assert.equal(t.composer.body.peek(), input.text);
  } finally {
    t.composer[Symbol.dispose]();
  }
});

for (const keepOpen of [false, true])
  test(`Compose starts fresh after an anonymous save with keepOpen=${keepOpen}`, async () => {
    const t = fixture();
    try {
      t.composer.discard();
      await t.composer.navigate(input, "new");
      await t.composer.save(false, keepOpen);
      assert.equal(t.composer.draftId.peek(), uuid(900));
      t.composer.close();
      await t.composer.navigate({ mailboxId: "box" }, "new");
      assert.equal(t.composer.draftId.peek(), undefined);
      assert.equal(t.composer.body.peek(), "");
      assert.equal(t.composer.subject.peek(), "");
      assert.equal(t.composer.to.peek(), "");
    } finally {
      t.composer[Symbol.dispose]();
    }
  });

test("leaving an unfinished new message saves it without turning Compose into its resume link", async () => {
  const t = fixture();
  try {
    t.composer.discard();
    await t.composer.navigate({ mailboxId: "box" }, "new");
    t.composer.body.value = "Keep this anonymous draft";
    assert.equal(await t.composer.navigate({ ...input, text: "" }, "conversation"), true);
    assert.equal(t.ids(), 1);
    assert.equal(await t.composer.navigate({ mailboxId: "box" }, "new"), true);
    assert.equal(t.composer.draftId.peek(), undefined);
    assert.equal(t.composer.body.peek(), "");
  } finally {
    t.composer[Symbol.dispose]();
  }
});
