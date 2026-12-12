import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import type { Mail } from "../../src/core/contracts/mail.ts";
import { MailModel, type MailSendReceipt } from "../../src/core/models/mail.ts";
import { ComposerModel, type DraftRecoveryStore } from "../../src/core/models/composer.ts";
import {
  SendIntentsModel,
  type PendingSendIntent,
  type SendIntentMail,
  type SendIntentRecoveryStore,
} from "../../src/core/models/send-intents.ts";

const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
const draft: Mail = {
  id: "draft",
  mailboxId: "box",
  from: "owner@example.test",
  to: "recipient@example.test",
  cc: "copy@example.test",
  bcc: "private@example.test",
  senderName: "Owner",
  subject: "Saved",
  text: "Private saved text",
  folder: "drafts",
  originFolder: "drafts",
  unread: false,
  starred: false,
  categoryId: null,
  confidence: null,
  classificationModel: null,
  receivedAt: "2026-10-16T09:00:00.000Z",
  replyToId: null,
  isDemo: false,
  deliveryState: "idle",
  sendRevision: 7,
  spamVerdict: "unknown",
  spamSource: "none",
  spamRevision: 0,
  spamClassifiedAt: null,
};
function receipt(
  record: PendingSendIntent,
  state: MailSendReceipt["attempt"]["state"] = "accepted",
): MailSendReceipt {
  return {
    message: {
      ...draft,
      id: record.mailId,
      folder: state === "accepted" ? "sent" : "drafts",
      deliveryState: state === "accepted" ? "sent" : "uncertain",
      sendRevision: record.revision + 1,
    },
    attempt: {
      id: record.intentId,
      mailId: record.mailId,
      mailboxId: "box",
      origin: "live",
      state,
      revision: 0,
      leaseUntil: 0,
      createdAt: 1,
      startedAt: 1,
      updatedAt: 2,
      initiatedBy: "owner",
      reason: state === "accepted" ? null : "provider_unknown",
      providerMessageId: state === "accepted" ? "receipt" : null,
      rfcMessageId: "<wire@example.test>",
      acceptanceSource: state === "accepted" ? "provider" : null,
      reviewOutcome: null,
      reviewedBy: null,
      reviewedAt: null,
      snapshot: {
        from: draft.from,
        to: draft.to,
        cc: draft.cc!,
        bcc: draft.bcc!,
        subject: draft.subject,
        revision: record.revision,
        payloadHash: "a".repeat(64),
        attachmentRevision: 0,
      },
      canReviewAccepted: state === "unknown",
      canReviewNotAccepted: state === "unknown",
    },
  };
}
function storage() {
  const values = new Map<string, string>();
  const store: SendIntentRecoveryStore = {
    read: (key) => values.get(key) ?? null,
    write: (key, value) => {
      values.set(key, value);
    },
    remove: (key) => {
      values.delete(key);
    },
    clear: () => values.clear(),
  };
  return { values, store };
}
function setup(
  options: {
    store?: SendIntentRecoveryStore;
    send?: SendIntentMail["send"];
    fetch?: typeof fetch;
  } = {},
) {
  const persisted = storage(),
    calls: PendingSendIntent[] = [],
    applied: Mail[] = [];
  let allocated = 0;
  const mail: SendIntentMail = {
    send:
      options.send ??
      (async (mailId, body) => {
        const record = { mailId, ...body };
        calls.push(record);
        return receipt(record);
      }),
    acceptMessage: (message) => {
      applied.push(message);
    },
    error: signal<string | null>(null),
  };
  const model = new SendIntentsModel(
    createApiClient({
      baseUrl: "",
      fetch:
        options.fetch ??
        (async () => {
          throw new Error("Unexpected API call");
        }),
    }),
    mail,
    options.store ?? persisted.store,
    () => id(++allocated),
  );
  return { model, mail, calls, applied, ...persisted, allocated: () => allocated };
}

test("durable intent is verified before dispatch and accepted receipt retires only that intent", async () => {
  const persisted = storage();
  persisted.values.set("composition", "private composition");
  const t = setup({
    store: persisted.store,
    send: async (mailId, body, signal) => {
      assert.equal(signal?.aborted, false);
      assert.deepEqual(JSON.parse(persisted.values.get("send-intents:v1:user:workspace")!), [
        { mailId, ...body },
      ]);
      return receipt({ mailId, ...body });
    },
  });
  try {
    t.model.setContext("user:workspace");
    assert.equal(await t.model.send(draft), true);
    assert.equal(t.allocated(), 1);
    assert.deepEqual(t.model.pendingRecords.peek(), []);
    assert.equal(persisted.values.get("send-intents:v1:user:workspace"), "[]");
    assert.equal(persisted.values.get("composition"), "private composition");
    assert.equal(t.applied[0]?.deliveryState, "sent");
  } finally {
    t.model[Symbol.dispose]();
  }
});

test("the send in flight stays out of the recovery panel until it ends without a receipt", async () => {
  let respond: (value: MailSendReceipt | null) => void = () => {};
  const t = setup({
    send: () => new Promise((resolve) => (respond = resolve)),
  });
  try {
    t.model.setContext("user:workspace");
    const sending = t.model.send(draft);
    await Promise.resolve();
    assert.equal(t.model.pendingRecords.peek().length, 1);
    assert.deepEqual(t.model.unconfirmedRecords.peek(), []);
    respond(null);
    assert.equal(await sending, false);
    assert.deepEqual(t.model.unconfirmedRecords.peek(), t.model.pendingRecords.peek());
    assert.equal(t.model.unconfirmedRecords.peek().length, 1);
  } finally {
    t.model[Symbol.dispose]();
  }
});

test("storage throws or silently losing a write prevents every send", async () => {
  for (const silent of [false, true]) {
    const t = setup({
      store: {
        read: () => null,
        write: () => {
          if (!silent) throw new Error("Full");
        },
        remove: () => {},
      },
    });
    try {
      t.model.setContext("user:workspace");
      assert.equal(await t.model.send(draft), false);
      assert.equal(t.calls.length, 0);
      assert.equal(t.model.ready.peek(), false);
      assert.match(t.model.error.peek()!, /recovery could not be saved/);
    } finally {
      t.model[Symbol.dispose]();
    }
  }
});

test("unknown transport survives reload/context changes and 404 enables only an explicit same-intent retry", async () => {
  const persisted = storage();
  const calls: PendingSendIntent[] = [];
  let accepted = false,
    reads = 0,
    allocations = 0;
  const mail: SendIntentMail = {
    send: async (mailId, body) => {
      const record = { mailId, ...body };
      calls.push(record);
      return accepted ? receipt(record) : null;
    },
    acceptMessage: () => {},
    error: signal(null),
  };
  const api = createApiClient({
    baseUrl: "",
    fetch: async (url, init) => {
      assert.equal(String(url), `/api/mail-send-attempts/${id(1)}`);
      assert.equal(init?.method, "GET");
      reads++;
      return new Response(JSON.stringify({ error: { code: "not_found", message: "No attempt" } }), {
        status: 404,
      });
    },
  });
  let model = new SendIntentsModel(api, mail, persisted.store, () => id(++allocations));
  try {
    model.setContext("user:one");
    assert.equal(await model.send(draft), false);
    const record = model.pendingRecords.peek()[0]!;
    assert.equal(reads, 0);
    model[Symbol.dispose]();
    model = new SendIntentsModel(api, mail, persisted.store, () => id(++allocations));
    model.setContext("user:two");
    assert.deepEqual(model.pendingRecords.peek(), []);
    model.setContext("user:one");
    assert.deepEqual(model.pendingRecords.peek(), [record]);
    assert.equal(await model.send(draft), false);
    assert.equal(await model.retry(record), false);
    assert.equal(allocations, 1);
    assert.equal(calls.length, 1);
    assert.equal(await model.check(record), false);
    assert.deepEqual(model.missing.peek(), [record.intentId]);
    assert.deepEqual(model.missingRecords.peek(), [record]);
    assert.equal(calls.length, 1);
    accepted = true;
    assert.equal(await model.retry(record), true);
    assert.deepEqual(calls, [record, record]);
    assert.equal(allocations, 1);
    assert.deepEqual(model.pendingRecords.peek(), []);
  } finally {
    model[Symbol.dispose]();
  }
});

test("typed unknown receipts retire local pending, keep the owned uncertain draft and require a fresh human intent after unlock", async () => {
  let state: "unknown" | "accepted" = "unknown";
  const calls: PendingSendIntent[] = [];
  const t = setup({
    send: async (mailId, body) => {
      const record = { mailId, ...body };
      calls.push(record);
      return receipt(record, state);
    },
  });
  try {
    t.model.setContext("user:workspace");
    assert.equal(await t.model.send(draft), false);
    assert.deepEqual(t.model.pendingRecords.peek(), []);
    assert.equal(t.applied[0]?.deliveryState, "uncertain");
    assert.match(t.model.error.peek()!, /not confirmed/);
    state = "accepted";
    assert.equal(await t.model.send({ ...draft, sendRevision: 8 }), true);
    assert.deepEqual(calls, [
      { mailId: draft.id, intentId: id(1), revision: 7 },
      { mailId: draft.id, intentId: id(2), revision: 8 },
    ]);
  } finally {
    t.model[Symbol.dispose]();
  }
});

test("GET receipt reconciles without POST, including a deleted source message", async () => {
  for (const deleted of [false, true]) {
    const persisted = storage(),
      record = { mailId: draft.id, intentId: id(1), revision: 7 };
    persisted.values.set("send-intents:v1:user:workspace", JSON.stringify([record]));
    const t = setup({
      store: persisted.store,
      fetch: async (_url, init) => {
        assert.equal(init?.method, "GET");
        return new Response(
          JSON.stringify({ ...receipt(record), ...(deleted ? { message: null } : {}) }),
        );
      },
    });
    try {
      t.model.setContext("user:workspace");
      assert.equal(await t.model.check(record), true);
      assert.equal(t.calls.length, 0);
      assert.equal(t.allocated(), 0);
      assert.equal(t.applied.length, deleted ? 0 : 1);
      assert.deepEqual(t.model.pendingRecords.peek(), []);
    } finally {
      t.model[Symbol.dispose]();
    }
  }
});

test("conflicting acceptance receipts remain explicit rather than claiming non-acceptance", async () => {
  const t = setup({ send: async (mailId, body) => receipt({ mailId, ...body }, "conflict") });
  try {
    t.model.setContext("user:workspace");
    assert.equal(await t.model.send(draft), false);
    assert.deepEqual(t.model.pendingRecords.peek(), []);
    assert.match(t.model.error.peek()!, /acceptance evidence conflicts/);
    assert.doesNotMatch(t.model.error.peek()!, /was not accepted/);
  } finally {
    t.model[Symbol.dispose]();
  }
});

test("failed checks never enable retry and malformed recovery is retained while new sends stay blocked", async () => {
  const persisted = storage(),
    record = { mailId: draft.id, intentId: id(1), revision: 7 };
  persisted.values.set("send-intents:v1:user:workspace", JSON.stringify([record]));
  const t = setup({
    store: persisted.store,
    fetch: async () =>
      new Response(
        JSON.stringify({
          error: { code: "unavailable", message: "Journal unavailable" },
        }),
        { status: 503 },
      ),
  });
  try {
    t.model.setContext("user:workspace");
    assert.equal(await t.model.check(record), false);
    assert.equal(await t.model.retry(record), false);
    assert.deepEqual(t.model.missing.peek(), []);
    assert.deepEqual(t.model.pendingRecords.peek(), [record]);
    persisted.values.set("send-intents:v1:user:workspace", "{broken");
    assert.equal(t.model.reloadLocal(), false);
    assert.equal(await t.model.send({ ...draft, id: "different" }), false);
    assert.equal(t.calls.length, 0);
    assert.equal(persisted.values.get("send-intents:v1:user:workspace"), "{broken");
  } finally {
    t.model[Symbol.dispose]();
  }
});

test("context abort during asynchronous cookie lookup prevents a journal request using a newer account", async () => {
  const persisted = storage(),
    record = { mailId: draft.id, intentId: id(1), revision: 7 };
  persisted.values.set("send-intents:v1:user:one", JSON.stringify([record]));
  let release!: (headers: Record<string, string>) => void,
    requests = 0;
  const api = createApiClient({
    baseUrl: "",
    headers: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    fetch: async () => {
      requests++;
      return new Response(JSON.stringify(receipt(record)));
    },
  });
  const t = setup();
  const model = new SendIntentsModel(api, t.mail, persisted.store, () => id(2));
  try {
    model.setContext("user:one");
    const pending = model.check(record);
    model.setContext("user:two");
    release({ Cookie: "new-account" });
    assert.equal(await pending, false);
    assert.equal(requests, 0);
    assert.deepEqual(model.pendingRecords.peek(), []);
    assert.equal(model.error.peek(), null);
    model.setContext("user:one");
    assert.deepEqual(model.pendingRecords.peek(), [record]);
    model.logout();
    assert.deepEqual(model.pendingRecords.peek(), []);
    assert.equal(persisted.values.size, 0);
  } finally {
    model[Symbol.dispose]();
    t.model[Symbol.dispose]();
  }
});

test("MailModel reset aborts the actual send before asynchronous cookie lookup can dispatch", async () => {
  let hold = false,
    release!: (headers: Record<string, string>) => void,
    posts = 0;
  const api = createApiClient({
    baseUrl: "",
    headers: () =>
      hold
        ? new Promise((resolve) => {
            release = resolve;
          })
        : {},
    fetch: async (url) => {
      const path = String(url);
      if (path.endsWith("/send")) {
        posts++;
        throw new Error("Must not dispatch");
      }
      if (path.startsWith("/api/mailboxes"))
        return new Response(
          JSON.stringify({ mailboxes: [], classificationAvailable: false, deliveryMode: "local" }),
        );
      if (path.startsWith("/api/categories"))
        return new Response(JSON.stringify({ categories: [] }));
      return new Response(JSON.stringify({ messages: [draft], nextCursor: null }));
    },
  });
  const mail = new MailModel(api),
    persisted = storage(),
    model = new SendIntentsModel(api, mail, persisted.store, () => id(1));
  try {
    await mail.load();
    model.setContext("user:one");
    hold = true;
    const pending = model.send(draft);
    mail.reset();
    model.setContext("user:two");
    release({ Cookie: "new-account" });
    assert.equal(await pending, false);
    assert.equal(posts, 0);
    assert.deepEqual(mail.messages.peek(), []);
    assert.deepEqual(model.pendingRecords.peek(), []);
    assert.equal(persisted.values.has("send-intents:v1:user:one"), true);
  } finally {
    model[Symbol.dispose]();
    mail[Symbol.dispose]();
  }
});

test("composer autosave clears composition recovery independently before persisting the send intent", async () => {
  const composition = new Map<string, string>(),
    persisted = storage();
  const recovery: DraftRecoveryStore = {
    read: (key) => composition.get(key) ?? null,
    write: (key, value) => {
      composition.set(key, value);
    },
    remove: (key) => {
      composition.delete(key);
    },
    clear: () => composition.clear(),
  };
  let sends = 0;
  const mail = {
    saveDraft: async () => draft,
    readDraft: async () => draft,
    draftConflict: signal(false),
    creationReplayed: signal(false),
    checkDraftCreation: async () => ({ found: false as const }),
    cancelDraftCreation: async () => null,
    send: async () => {
      sends++;
      assert.equal(composition.has("user:workspace"), false);
      assert.ok(persisted.values.get("send-intents:v1:user:workspace"));
      return null;
    },
    acceptMessage: () => {},
    error: signal<string | null>(null),
    status: signal<"ready">("ready"),
    busy: signal(false),
  };
  const intents = new SendIntentsModel(
    createApiClient({
      baseUrl: "",
      fetch: async () => {
        throw new Error("No journal request was authorized");
      },
    }),
    mail,
    persisted.store,
    () => id(1),
  );
  const composer = new ComposerModel(mail, recovery, intents, () => id(99));
  try {
    composer.setContext("user:workspace");
    composer.start({ mailboxId: "box" });
    composer.to.value = draft.to;
    composer.cc.value = draft.cc!;
    composer.bcc.value = draft.bcc!;
    composer.subject.value = draft.subject;
    composer.body.value = draft.text;
    assert.equal(composition.has("user:workspace"), true);
    assert.equal(await composer.save(true), false);
    assert.equal(sends, 1);
    assert.equal(composer.draftId.peek(), draft.id);
    assert.equal(composer.deliveryBlocked.peek(), true);
    assert.deepEqual(intents.pendingRecords.peek(), [
      { intentId: id(1), mailId: draft.id, revision: 7 },
    ]);
    assert.equal(composition.has("user:workspace"), false);
    composer.logout();
    assert.equal(persisted.values.has("send-intents:v1:user:workspace"), true);
  } finally {
    composer[Symbol.dispose]();
    intents[Symbol.dispose]();
  }
});

test("context cancellation also aborts the post-failure draft refresh before a newer cookie dispatch", async () => {
  let afterPost = false,
    release!: (headers: Record<string, string>) => void,
    posted = 0,
    reads = 0;
  const api = createApiClient({
    baseUrl: "",
    headers: () =>
      afterPost
        ? new Promise((resolve) => {
            release = resolve;
          })
        : {},
    fetch: async (url) => {
      const path = String(url);
      if (path.endsWith("/send")) {
        posted++;
        afterPost = true;
        throw new TypeError("Send response was lost");
      }
      if (path === `/api/mail/${draft.id}`) {
        reads++;
        return new Response(JSON.stringify({ message: { ...draft, deliveryState: "uncertain" } }));
      }
      if (path.startsWith("/api/mailboxes"))
        return new Response(
          JSON.stringify({ mailboxes: [], classificationAvailable: false, deliveryMode: "local" }),
        );
      if (path.startsWith("/api/categories"))
        return new Response(JSON.stringify({ categories: [] }));
      return new Response(JSON.stringify({ messages: [draft], nextCursor: null }));
    },
  });
  const mail = new MailModel(api),
    persisted = storage(),
    model = new SendIntentsModel(api, mail, persisted.store, () => id(1));
  try {
    await mail.load();
    model.setContext("user:one");
    const pending = model.send(draft);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(posted, 1);
    assert.ok(release, "post-failure refresh is awaiting platform cookie lookup");
    mail.reset();
    model.setContext("user:two");
    release({ Cookie: "new-account" });
    assert.equal(await pending, false);
    assert.equal(reads, 0);
    assert.deepEqual(mail.messages.peek(), []);
    assert.deepEqual(model.pendingRecords.peek(), []);
    model.setContext("user:one");
    assert.deepEqual(model.pendingRecords.peek(), [
      { intentId: id(1), mailId: draft.id, revision: 7 },
    ]);
  } finally {
    model[Symbol.dispose]();
    mail[Symbol.dispose]();
  }
});

test("composer without a send-intent dependency visibly blocks send before autosave", async () => {
  const t = setup(),
    persisted = storage();
  const recovery: DraftRecoveryStore = {
    ...persisted.store,
    clear: () => persisted.values.clear(),
  };
  let saved = 0;
  const mail = {
    ...t.mail,
    readDraft: async () => draft,
    draftConflict: signal(false),
    creationReplayed: signal(false),
    checkDraftCreation: async () => ({ found: false as const }),
    cancelDraftCreation: async () => null,
    status: signal<"ready">("ready"),
    busy: signal(false),
    saveDraft: async () => {
      saved++;
      return draft;
    },
  };
  const composer = new ComposerModel(mail, recovery);
  try {
    composer.setContext("user:workspace");
    composer.start({
      mailboxId: draft.mailboxId,
      to: draft.to,
      subject: draft.subject,
      text: draft.text,
    });
    assert.equal(composer.canSend.peek(), false);
    assert.match(composer.sendBlockedReason.peek()!, /recovery is unavailable/);
    assert.equal(await composer.save(true), false);
    assert.equal(saved, 0);
    assert.match(composer.error.peek()!, /recovery is unavailable/);
  } finally {
    composer[Symbol.dispose]();
    t.model[Symbol.dispose]();
  }
});

const noAttempt = () =>
  new Response(JSON.stringify({ error: { code: "not_found", message: "No attempt" } }), {
    status: 404,
  });

test("explicit retirement proves a missing intent was superseded before allowing a fresh human send", async () => {
  const persisted = storage(),
    record = { mailId: draft.id, intentId: id(10), revision: draft.sendRevision },
    paths: string[] = [],
    updated = { ...draft, subject: "Edited after lost request", sendRevision: 8 };
  persisted.values.set("send-intents:v1:user:workspace", JSON.stringify([record]));
  const t = setup({
    store: persisted.store,
    fetch: async (url, init) => {
      assert.equal(init?.method, "GET");
      assert.equal(init.signal?.aborted, false);
      paths.push(String(url));
      return String(url) === `/api/mail/${draft.id}`
        ? new Response(JSON.stringify({ message: updated }))
        : noAttempt();
    },
  });
  try {
    t.model.setContext("user:workspace");
    assert.equal(await t.model.retireSuperseded(record), false);
    assert.deepEqual(paths, [], "a previous confirmed missing receipt is required");
    await t.model.check(record);
    assert.equal(await t.model.retireSuperseded({ ...record, revision: 6 }), false);
    assert.equal(await t.model.retireSuperseded(record), true);
    assert.deepEqual(paths, [
      `/api/mail-send-attempts/${record.intentId}`,
      `/api/mail-send-attempts/${record.intentId}`,
      `/api/mail/${draft.id}`,
    ]);
    assert.equal(t.calls.length, 0);
    assert.equal(t.allocated(), 0);
    assert.deepEqual(t.applied, [updated]);
    assert.deepEqual(t.model.pendingRecords.peek(), []);
    assert.deepEqual(t.model.missing.peek(), []);
    assert.equal(persisted.values.get("send-intents:v1:user:workspace"), "[]");
    assert.equal(await t.model.send(updated), true);
    assert.deepEqual(t.calls, [{ mailId: draft.id, intentId: id(1), revision: 8 }]);
  } finally {
    t.model[Symbol.dispose]();
  }
});

test("retirement refuses unchanged revisions, non-drafts and uncertain or sending copies", async () => {
  for (const latest of [
    draft,
    { ...draft, sendRevision: 6 },
    { ...draft, folder: "sent", deliveryState: "sent", sendRevision: 8 },
    { ...draft, deliveryState: "uncertain", sendRevision: 8 },
    { ...draft, deliveryState: "sending", sendRevision: 8 },
    { ...draft, id: "other-owned-draft", sendRevision: 8 },
  ]) {
    const persisted = storage(),
      record = { mailId: draft.id, intentId: id(10), revision: draft.sendRevision },
      serialized = JSON.stringify([record]);
    persisted.values.set("send-intents:v1:user:workspace", serialized);
    const t = setup({
      store: persisted.store,
      fetch: async (url) =>
        String(url) === `/api/mail/${draft.id}`
          ? new Response(JSON.stringify({ message: latest }))
          : noAttempt(),
    });
    try {
      t.model.setContext("user:workspace");
      await t.model.check(record);
      assert.equal(await t.model.retireSuperseded(record), false);
      assert.match(t.model.error.peek()!, /not been superseded/);
      assert.deepEqual(t.model.pendingRecords.peek(), [record]);
      assert.deepEqual(t.model.missing.peek(), [record.intentId]);
      assert.deepEqual(JSON.parse(persisted.values.get("send-intents:v1:user:workspace")!), [
        record,
      ]);
      assert.equal(t.calls.length, 0);
      assert.equal(t.applied.length, 0);
    } finally {
      t.model[Symbol.dispose]();
    }
  }
});

test("a journal claim appearing before retirement is reconciled instead of treating the intent as unclaimed", async () => {
  for (const state of ["accepted", "unknown"] as const) {
    const persisted = storage(),
      record = { mailId: draft.id, intentId: id(10), revision: draft.sendRevision };
    let requests = 0;
    persisted.values.set("send-intents:v1:user:workspace", JSON.stringify([record]));
    const t = setup({
      store: persisted.store,
      fetch: async (url, init) => {
        assert.equal(init?.method, "GET");
        assert.equal(String(url), `/api/mail-send-attempts/${record.intentId}`);
        return ++requests === 1
          ? noAttempt()
          : new Response(JSON.stringify(receipt(record, state)));
      },
    });
    try {
      t.model.setContext("user:workspace");
      await t.model.check(record);
      assert.equal(await t.model.retireSuperseded(record), state === "accepted");
      assert.equal(requests, 2);
      assert.equal(t.applied[0]?.deliveryState, state === "accepted" ? "sent" : "uncertain");
      assert.deepEqual(t.model.pendingRecords.peek(), []);
      assert.deepEqual(t.model.missing.peek(), []);
      assert.equal(t.calls.length, 0);
      assert.equal(t.allocated(), 0);
    } finally {
      t.model[Symbol.dispose]();
    }
  }
});

test("failed retirement reads and storage failures retain the pending intent without dispatch", async () => {
  for (const failure of ["journal", "draft", "write", "readback"] as const) {
    const persisted = storage(),
      record = { mailId: draft.id, intentId: id(10), revision: draft.sendRevision },
      serialized = JSON.stringify([record]);
    let requests = 0,
      failReadback = false;
    persisted.values.set("send-intents:v1:user:workspace", serialized);
    const t = setup({
      store: {
        ...persisted.store,
        write: (key, value) => {
          if (value === "[]" && failure === "write") throw new Error("Store unavailable");
          persisted.store.write(key, value);
          if (value === "[]" && failure === "readback") failReadback = true;
        },
        read: (key) => {
          if (failReadback) {
            failReadback = false;
            throw new Error("Readback failed after removal write");
          }
          return persisted.store.read(key);
        },
      },
      fetch: async (url) => {
        requests++;
        if (requests === 1) return noAttempt();
        if (
          failure === "journal" ||
          (failure === "draft" && String(url) === `/api/mail/${draft.id}`)
        )
          return new Response(JSON.stringify({ error: { message: "Unavailable" } }), {
            status: 503,
          });
        return String(url) === `/api/mail/${draft.id}`
          ? new Response(JSON.stringify({ message: { ...draft, sendRevision: 8 } }))
          : noAttempt();
      },
    });
    try {
      t.model.setContext("user:workspace");
      await t.model.check(record);
      assert.equal(await t.model.retireSuperseded(record), false);
      assert.deepEqual(t.model.pendingRecords.peek(), [record]);
      assert.deepEqual(t.model.missing.peek(), [record.intentId]);
      assert.deepEqual(JSON.parse(persisted.values.get("send-intents:v1:user:workspace")!), [
        record,
      ]);
      assert.equal(t.model.status.peek(), "error");
      assert.equal(t.calls.length, 0);
      assert.equal(t.applied.length, 0);
    } finally {
      t.model[Symbol.dispose]();
    }
  }
});

test("context changes during either retirement read abort further requests and preserve the old scoped tuple", async () => {
  for (const phase of ["journal", "draft"] as const) {
    const persisted = storage(),
      record = { mailId: draft.id, intentId: id(10), revision: draft.sendRevision },
      paths: string[] = [];
    let release!: () => void, requestSignal: AbortSignal | null | undefined;
    persisted.values.set("send-intents:v1:user:one", JSON.stringify([record]));
    const t = setup({
      store: persisted.store,
      fetch: async (url, init) => {
        const path = String(url);
        paths.push(path);
        if (paths.length > 1 && (phase === "journal" || path === `/api/mail/${draft.id}`)) {
          requestSignal = init?.signal;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return path === `/api/mail/${draft.id}`
          ? new Response(JSON.stringify({ message: { ...draft, sendRevision: 8 } }))
          : noAttempt();
      },
    });
    try {
      t.model.setContext("user:one");
      await t.model.check(record);
      const retiring = t.model.retireSuperseded(record);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.ok(release);
      t.model.setContext("user:two");
      assert.equal(requestSignal?.aborted, true);
      release();
      assert.equal(await retiring, false);
      assert.equal(paths.length, phase === "journal" ? 2 : 3);
      assert.deepEqual(t.model.pendingRecords.peek(), []);
      assert.deepEqual(t.model.missing.peek(), []);
      assert.equal(t.model.error.peek(), null);
      assert.equal(t.calls.length, 0);
      assert.equal(t.applied.length, 0);
      t.model.setContext("user:one");
      assert.deepEqual(t.model.pendingRecords.peek(), [record]);
    } finally {
      t.model[Symbol.dispose]();
    }
  }
});
