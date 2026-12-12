import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError, createApiClient, type ApiClient } from "../../src/core/api/client.ts";
import type { Endpoint } from "../../src/core/api/endpoint.ts";
import * as contracts from "../../src/core/contracts/mail.ts";
import { setMailSpam } from "../../src/core/contracts/mail-spam.ts";
import { MailModel } from "../../src/core/models/mail.ts";

const message = (id: string, folder: contracts.Mail["folder"] = "inbox"): contracts.Mail => ({
  id,
  mailboxId: "box",
  from: "sender@example.test",
  to: "me@senlo.me",
  senderName: "Sender",
  subject: id,
  text: id,
  folder,
  originFolder: "inbox",
  unread: false,
  starred: false,
  categoryId: null,
  confidence: null,
  classificationModel: null,
  receivedAt: "2026-10-09T00:00:00.000Z",
  replyToId: null,
  isDemo: false,
  deliveryState: "idle",
  sendRevision: 0,
  spamVerdict: "unknown",
  spamSource: "none",
  spamRevision: 0,
  spamClassifiedAt: null,
});

test("spam classification posts the observed revision and retains the readable copy outside the page", async () => {
  let current = { ...message("incoming"), spamRevision: 4, hasOriginal: true };
  const writes: unknown[] = [];
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.getMail) return { message: current };
      if (endpoint === setMailSpam) {
        writes.push(input.body);
        const body = input.body as { verdict: "spam" | "not_spam"; revision: number };
        current = {
          ...current,
          folder: body.verdict === "spam" ? "spam" : "inbox",
          spamVerdict: body.verdict,
          spamSource: "manual",
          spamRevision: body.revision + 1,
          spamClassifiedAt: "2026-10-16T20:00:00.000Z",
        };
        return { message: current };
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.open(current);
    assert.equal(await model.setSpam(current, "spam"), true);
    assert.deepEqual(writes, [{ verdict: "spam", revision: 4 }]);
    assert.equal(model.selected.peek()?.folder, "spam");
    assert.equal(model.selected.peek()?.text, "incoming");
    assert.equal(model.selected.peek()?.hasOriginal, true);
    assert.equal(model.selected.peek()?.spamSource, "manual");
    assert.equal(model.filtered.peek().length, 0);
    model.messages.value = [];
    assert.equal(model.selected.peek()?.id, current.id);
    assert.equal(await model.setSpam(current, "not_spam"), true);
    assert.deepEqual(writes[1], { verdict: "not_spam", revision: 5 });
    assert.equal(model.selected.peek()?.folder, "inbox");
    assert.match(model.notice.peek(), /not spam.*Inbox/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a stale spam revision refreshes the owned copy and requires a separate reviewed choice", async () => {
  const observed = message("stale"),
    latest = {
      ...observed,
      spamRevision: 2,
      spamVerdict: "not_spam" as const,
      spamSource: "manual" as const,
    };
  let writes = 0,
    reads = 0;
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === setMailSpam) {
        writes++;
        assert.deepEqual(input.body, { verdict: "spam", revision: 0 });
        throw new ApiError(409, "conflict", "This classification changed.");
      }
      if (endpoint === contracts.getMail) {
        reads++;
        assert.deepEqual(input.params, { id: observed.id });
        return { message: latest };
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.open(observed);
    assert.equal(await model.setSpam(observed, "spam"), false);
    assert.equal(writes, 1);
    assert.equal(reads, 1);
    assert.equal(model.selected.peek()?.spamRevision, 2);
    assert.equal(model.error.peek(), "This classification changed.");
    assert.match(model.notice.peek(), /refreshed.*Review/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a mailbox refresh started before a spam receipt cannot restore its stale classification", async () => {
  const observed = message("refresh-race"),
    classified = {
      ...observed,
      folder: "spam" as const,
      spamVerdict: "spam" as const,
      spamSource: "manual" as const,
      spamRevision: 1,
    };
  let hold = false,
    resolve!: (value: unknown) => void;
  const page = new Promise((done) => {
    resolve = done;
  });
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.listMail && hold) return page;
      if (endpoint === contracts.getMail) return { message: observed };
      if (endpoint === setMailSpam) return { message: classified };
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.open(observed);
    hold = true;
    const refreshing = model.refreshMail();
    assert.equal(await model.setSpam(observed, "spam"), true);
    resolve({ messages: [observed], nextCursor: null });
    await refreshing;
    assert.equal(model.selected.peek()?.spamVerdict, "spam");
    assert.equal(model.selected.peek()?.spamRevision, 1);
  } finally {
    model[Symbol.dispose]();
  }
});

test("an ambiguous spam response never replays its write and explains an unavailable reread", async () => {
  let writes = 0,
    reads = 0;
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === setMailSpam) {
        writes++;
        throw new ApiError(503, "unavailable", "Receipt unavailable.");
      }
      if (endpoint === contracts.getMail) {
        reads++;
        throw new ApiError(503, "unavailable", "Read unavailable.");
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    assert.equal(await model.setSpam(message("ambiguous"), "spam"), false);
    assert.equal(writes, 1);
    assert.equal(reads, 1);
    assert.equal(model.error.peek(), "Receipt unavailable.");
    assert.match(model.notice.peek(), /not confirmed.*Reopen/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a spam write is aborted on workspace reset and cannot publish or launch a recovery read", async () => {
  let resolve!: (value: unknown) => void;
  const response = new Promise((done) => {
    resolve = done;
  });
  let writeSignal: AbortSignal | undefined,
    writes = 0,
    reads = 0;
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === setMailSpam) {
        writes++;
        writeSignal = input.signal as AbortSignal;
        return response;
      }
      if (endpoint === contracts.getMail) {
        reads++;
        return { message: message("old") };
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    const pending = model.setSpam(message("old"), "spam");
    assert.equal(await model.setSpam(message("other"), "spam"), false);
    model.reset();
    assert.equal(writeSignal?.aborted, true);
    resolve({ message: { ...message("old", "spam"), spamVerdict: "spam" } });
    assert.equal(await pending, false);
    assert.equal(writes, 1);
    assert.equal(reads, 0);
    assert.equal(model.messages.peek().length, 0);
    assert.equal(model.error.peek(), null);
    assert.equal(model.notice.peek(), "");
  } finally {
    model[Symbol.dispose]();
  }
});

test("spam actions reject draft/sent origins, unresolved copies and unavailable mailboxes", async () => {
  let writes = 0;
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === setMailSpam) writes++;
      return initial(endpoint);
    }),
  );
  try {
    assert.equal(await model.setSpam(message("idle-model"), "spam"), false);
    await model.load();
    for (const item of [
      { ...message("draft", "trash"), originFolder: "drafts" as const },
      { ...message("sent", "trash"), originFolder: "sent" as const },
      { ...message("unresolved"), deliveryState: "uncertain" },
    ])
      assert.equal(await model.setSpam(item, "spam"), false);
    assert.equal(writes, 0);
    assert.match(model.error.peek()!, /resolved incoming/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("Spam search and paging keep their folder filters and restoring a classified copy names Spam", async () => {
  const classified = { ...message("spam", "spam"), spamVerdict: "spam" as const };
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.listMail) {
        assert.equal((input.query as { folder: string }).folder, "spam");
        assert.equal((input.query as { q: string }).q, "sender@example.test");
        return (input.query as { cursor?: string }).cursor
          ? { messages: [classified], nextCursor: null }
          : { messages: [], nextCursor: "next" };
      }
      if (endpoint === contracts.restoreMail) return { message: classified };
      return initial(endpoint);
    }),
  );
  try {
    model.folder.value = "spam";
    model.query.value = "sender@example.test";
    await model.load();
    await model.more();
    assert.deepEqual(
      model.filtered.peek().map((item) => item.id),
      [classified.id],
    );
    assert.equal(await model.restore(classified.id), true);
    assert.equal(model.notice.peek(), "Message restored to Spam.");
  } finally {
    model[Symbol.dispose]();
  }
});
test("Starred only narrows the current folder and unstarring keeps the reader open", async () => {
  const starred = { ...message("kept", "trash"), starred: true };
  const queries: Record<string, unknown>[] = [];
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.listMail) {
        queries.push(input.query as Record<string, unknown>);
        return { messages: [starred, message("plain", "trash")], nextCursor: null };
      }
      if (endpoint === contracts.updateMail) return { message: { ...starred, starred: false } };
      return initial(endpoint);
    }),
  );
  try {
    model.folder.value = "trash";
    model.starredOnly.value = true;
    await model.load();
    assert.deepEqual(queries.at(-1), { folder: "trash", starred: "true", body: "preview" });
    assert.deepEqual(
      model.filtered.peek().map((item) => item.id),
      [starred.id],
    );
    model.open(starred);
    assert.equal(await model.patch(starred.id, { starred: false }), true);
    assert.deepEqual(model.filtered.peek(), []);
    assert.equal(model.selected.peek()?.id, starred.id);
  } finally {
    model[Symbol.dispose]();
  }
});
function apiWith(
  handler: (endpoint: Endpoint, input: Record<string, unknown>) => unknown,
): ApiClient {
  return {
    call: async (endpoint: Endpoint, input: Record<string, unknown> = {}) =>
      handler(endpoint, input),
  } as ApiClient;
}
function initial(endpoint: Endpoint) {
  if (endpoint === contracts.listMailboxes)
    return { mailboxes: [], classificationAvailable: false, deliveryMode: "local" };
  if (endpoint === contracts.listMail) return { messages: [], nextCursor: null };
  if (endpoint === contracts.listCategories) return { categories: [] };
  if (endpoint === contracts.listEvents) return { events: [], nextCursor: null };
  throw new Error(`Unexpected endpoint ${endpoint.path}`);
}

test("calendar opens a source message outside the loaded mail page", async () => {
  const source = message("older-source", "trash");
  const model = new MailModel(
    apiWith((endpoint) =>
      endpoint === contracts.getMail ? { message: source } : initial(endpoint),
    ),
  );
  try {
    await model.load();
    assert.equal(await model.openById(source.id), true);
    assert.equal(model.folder.peek(), "trash");
    assert.equal(model.selected.peek()?.id, source.id);
    // A new page need not contain this older message; the reader still does.
    model.messages.value = [message("newer-source", "trash")];
    assert.equal(model.selected.peek()?.id, source.id);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a mutation from a previous workspace cannot populate a new workspace", async () => {
  let resolve!: (value: unknown) => void;
  const response = new Promise((r) => {
    resolve = r;
  });
  const model = new MailModel(
    apiWith((endpoint) => (endpoint === contracts.updateMail ? response : initial(endpoint))),
  );
  try {
    await model.load();
    const pending = model.patch("old-workspace-message", { starred: true });
    await model.load();
    resolve({ message: message("old-workspace-message") });
    assert.equal(await pending, false);
    assert.equal(model.messages.peek().length, 0);
    assert.equal(model.busy.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("address search results survive client filtering", async () => {
  const model = new MailModel(apiWith(initial));
  try {
    model.query.value = "sender@example.test";
    model.messages.value = [message("matching-server-result")];
    assert.equal(model.filtered.peek().length, 1);
  } finally {
    model[Symbol.dispose]();
  }
});

test("failed sending refreshes the owned draft lock while preserving its original error", async () => {
  const draft = { ...message("failed-delivery", "drafts"), deliveryState: "uncertain" };
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.sendDraft)
        throw new ApiError(502, "http_error", "Delivery could not be confirmed.");
      if (endpoint === contracts.getMail) {
        assert.equal((input.signal as AbortSignal).aborted, false);
        return { message: draft };
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    assert.equal(
      await model.send(draft.id, {
        intentId: "00000000-0000-4000-8000-000000000001",
        revision: 0,
      }),
      null,
    );
    assert.equal(model.messages.peek()[0]?.deliveryState, "uncertain");
    assert.equal(model.error.peek(), "Delivery could not be confirmed.");
  } finally {
    model[Symbol.dispose]();
  }
});

test("category updates retain focused conversation and deletion clears its classification evidence", async () => {
  const cat = {
    id: "cat",
    name: "Customers",
    description: "Customer mail",
    color: "violet" as const,
    view: "chat" as const,
    autoArchive: false,
  };
  const source = {
    ...message("older-source", "trash"),
    categoryId: cat.id,
    confidence: 90,
    classificationModel: "clef-flash",
  };
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.getMail) return { message: source };
      if (endpoint === contracts.updateCategory) return { category: cat };
      if (endpoint === contracts.deleteCategory) return { deleted: true };
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.categories.value = [{ ...cat, name: "Clients" }];
    await model.openById(source.id);
    assert.equal(await model.editCategory(cat.id, cat), true);
    assert.equal(model.categories.peek()[0]?.name, "Customers");
    assert.equal(model.selected.peek()?.categoryId, cat.id);
    model.messages.value = [];
    assert.equal(await model.removeCategory(cat.id), true);
    assert.equal(model.selected.peek()?.categoryId, null);
    assert.equal(model.selected.peek()?.confidence, null);
    assert.equal(model.selected.peek()?.classificationModel, null);
  } finally {
    model[Symbol.dispose]();
  }
});

test("sign-out suspension cannot launch follow-up mailbox reads after initialization resolves", async () => {
  let resolve!: (value: unknown) => void;
  const boxes = new Promise((r) => {
    resolve = r;
  });
  const called: Endpoint[] = [];
  const model = new MailModel(
    apiWith((endpoint) => {
      called.push(endpoint);
      return endpoint === contracts.listMailboxes ? boxes : initial(endpoint);
    }),
  );
  try {
    const loading = model.load();
    // Start-up reads begin together; suspension must not add any after them.
    const startedBeforeSuspend = [...called];
    model.suspend();
    resolve({ mailboxes: [], classificationAvailable: false, deliveryMode: "local" });
    await loading;
    assert.ok(startedBeforeSuspend.includes(contracts.listMailboxes));
    assert.deepEqual(called, startedBeforeSuspend);
    assert.equal(model.status.peek(), "idle");
  } finally {
    model[Symbol.dispose]();
  }
});

test("agent refresh preserves reader selection outside the page and updates its message", async () => {
  let source = message("older-agent-message", "inbox");
  const model = new MailModel(
    apiWith((endpoint) =>
      endpoint === contracts.getMail ? { message: source } : initial(endpoint),
    ),
  );
  try {
    await model.load();
    await model.openById(source.id);
    source = { ...source, folder: "trash", starred: true, text: "Agent edited body" };
    await model.refreshMail();
    assert.equal(model.selectedId.peek(), source.id);
    assert.equal(model.selected.peek()?.folder, "trash");
    assert.equal(model.selected.peek()?.text, "Agent edited body");
    assert.equal(model.selected.peek()?.starred, true);
    assert.equal(model.status.peek(), "ready");
  } finally {
    model[Symbol.dispose]();
  }
});

test("agent refresh cannot restore private messages after workspace reset", async () => {
  let resolve!: (value: unknown) => void;
  let hold = false;
  const pending = new Promise((r) => {
    resolve = r;
  });
  const model = new MailModel(
    apiWith((endpoint) => (endpoint === contracts.listMail && hold ? pending : initial(endpoint))),
  );
  try {
    await model.load();
    hold = true;
    const refresh = model.refreshMail();
    model.reset();
    resolve({ messages: [message("previous-workspace")], nextCursor: null });
    await refresh;
    assert.equal(model.messages.peek().length, 0);
    assert.equal(model.selected.peek(), null);
  } finally {
    model[Symbol.dispose]();
  }
});

test("refresh reconciles unread mail and the selected copy without clearing the reader", async () => {
  let rows = [message("selected")],
    unread = 0;
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.listMail) return { messages: rows, nextCursor: null };
      if (endpoint === contracts.listMailboxes)
        return { ...initial(endpoint), inboxUnread: unread };
      if (endpoint === contracts.getMail) return { message: { ...rows[0], text: "Current body" } };
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.open(rows[0]!);
    rows = [...rows, { ...message("arrived"), unread: true }];
    unread = 1;
    await model.refreshMail();
    assert.equal(model.selectedId.peek(), "selected");
    assert.equal(model.selected.peek()?.text, "Current body");
    assert.equal(model.messages.peek().length, 2);
    assert.equal(model.inboxUnread.peek(), 1);
    assert.equal(model.status.peek(), "ready");
    assert.equal(model.refreshing.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a missing selected message does not block new mail from refreshing", async () => {
  let missing = false;
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.listMail)
        return { messages: [message("deleted"), message("new")], nextCursor: null };
      if (endpoint === contracts.getMail) {
        if (missing) throw new ApiError(404, "not_found", "Message not found.");
        return { message: message("deleted") };
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.open(message("deleted"));
    missing = true;
    await model.refreshMail();
    assert.deepEqual(
      model.messages.peek().map((row) => row.id),
      ["new"],
    );
    assert.equal(model.selectedId.peek(), null);
    assert.equal(model.selected.peek(), null);
    assert.equal(model.error.peek(), null);
  } finally {
    model[Symbol.dispose]();
  }
});

test("refresh coalesces returns, aborts on suspension and starts no private read while idle", async () => {
  let hold = false,
    reads = 0,
    resolve!: (value: unknown) => void;
  let signal: AbortSignal | undefined;
  const pending = new Promise((done) => {
    resolve = done;
  });
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.listMail && hold) {
        reads++;
        signal = input.signal as AbortSignal;
        return pending;
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.refreshMail();
    assert.equal(reads, 0);
    await model.load();
    hold = true;
    const first = model.refreshMail();
    await model.refreshMail();
    assert.equal(reads, 1);
    assert.equal(model.refreshing.peek(), true);
    model.suspend();
    assert.equal(signal?.aborted, true);
    resolve({ messages: [message("late")], nextCursor: null });
    await first;
    await model.refreshMail();
    assert.equal(reads, 1);
    assert.equal(model.messages.peek().length, 0);
    assert.equal(model.refreshing.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a late refresh cannot undo a newer message mutation or its unread count", async () => {
  let hold = false,
    resolve!: (value: unknown) => void;
  const original = { ...message("current"), unread: true };
  const pending = new Promise((done) => {
    resolve = done;
  });
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.listMail)
        return hold ? pending : { messages: [original], nextCursor: null };
      if (endpoint === contracts.listMailboxes) return { ...initial(endpoint), inboxUnread: 1 };
      if (endpoint === contracts.updateMail)
        return { message: { ...original, unread: false, starred: true } };
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    hold = true;
    const refresh = model.refreshMail();
    await model.patch(original.id, { starred: true, unread: false });
    resolve({ messages: [original], nextCursor: null });
    await refresh;
    assert.equal(model.messages.peek()[0]?.starred, true);
    assert.equal(model.messages.peek()[0]?.unread, false);
    assert.equal(model.inboxUnread.peek(), 0);
  } finally {
    model[Symbol.dispose]();
  }
});

test("selection made during a refresh stays readable outside the new page", async () => {
  let hold = false,
    resolve!: (value: unknown) => void;
  const original = message("original"),
    next = message("next");
  const pending = new Promise((done) => {
    resolve = done;
  });
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.listMail)
        return hold ? pending : { messages: [original, next], nextCursor: null };
      if (endpoint === contracts.getMail) return { message: original };
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.open(original);
    hold = true;
    const refresh = model.refreshMail();
    model.open(next);
    resolve({ messages: [message("newest")], nextCursor: "older" });
    await refresh;
    assert.equal(model.selectedId.peek(), next.id);
    assert.equal(model.selected.peek()?.id, next.id);
    assert.equal(model.nextCursor.peek(), "older");
  } finally {
    model[Symbol.dispose]();
  }
});

test("a failed refresh preserves mail and count; a changed filter rejects its late error", async () => {
  let fail = false,
    reject!: (reason: unknown) => void;
  const pending = new Promise((_, failed) => {
    reject = failed;
  });
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.listMail)
        return fail ? pending : { messages: [message("kept")], nextCursor: null };
      if (endpoint === contracts.listMailboxes) return { ...initial(endpoint), inboxUnread: 3 };
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    fail = true;
    const refresh = model.refreshMail();
    model.query.value = "new search";
    reject(new ApiError(503, "unavailable", "Previous folder failed."));
    await refresh;
    assert.equal(model.error.peek(), null);
    assert.equal(model.messages.peek()[0]?.id, "kept");
    assert.equal(model.inboxUnread.peek(), 3);
    assert.equal(model.refreshing.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("Delete forever removes the selected Trash message; Empty trash repeats bounded pages and reports kept mail", async () => {
  let trash = [message("one", "trash"), message("two", "trash"), message("kept", "trash")];
  const calls: string[] = [];
  let pages = 0;
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.listMail) return { messages: trash, nextCursor: null };
      if (endpoint === contracts.getMail) return { message: trash[0] };
      if (endpoint === contracts.deleteMailForever) {
        const id = (input.params as { id: string }).id;
        calls.push(`delete:${id}`);
        trash = trash.filter((m) => m.id !== id);
        return { deleted: true };
      }
      if (endpoint === contracts.emptyTrash) {
        calls.push("empty");
        pages++;
        trash = trash.filter((m) => m.id === "kept");
        return { deleted: pages === 1 ? 1 : 0, kept: 1, more: pages === 1 };
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.folder.value = "trash";
    model.messages.value = trash;
    model.open(trash[0]!);
    assert.equal(await model.deleteForever("one"), true);
    assert.equal(model.selectedId.peek(), null);
    assert.deepEqual(
      model.messages.peek().map((m) => m.id),
      ["two", "kept"],
    );
    assert.match(model.notice.peek(), /deleted forever/);
    assert.equal(await model.emptyTrash("workspace"), true);
    assert.deepEqual(calls, ["delete:one", "empty", "empty"]);
    assert.deepEqual(
      model.messages.peek().map((m) => m.id),
      ["kept"],
    );
    assert.match(model.notice.peek(), /^1 message deleted forever\. 1 kept until/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a refused Delete forever keeps the message and shows the server reason", async () => {
  const kept = message("sending", "trash");
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.deleteMailForever)
        throw new ApiError(409, "conflict", "Resolve delivery before deleting this message.");
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.messages.value = [kept];
    assert.equal(await model.deleteForever(kept.id), false);
    assert.equal(model.messages.peek().length, 1);
    assert.equal(model.error.peek(), "Resolve delivery before deleting this message.");
  } finally {
    model[Symbol.dispose]();
  }
});

test("a quota-refused draft save clears an earlier success notice and keeps saved content", async () => {
  const saved = message("kept-draft", "drafts");
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.editDraft)
        throw new ApiError(413, "payload_too_large", "Workspace storage is full.");
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.messages.value = [saved];
    model.notice.value = "Draft saved.";
    const result = await model.saveDraft(
      {
        mailboxId: "box",
        to: "recipient@example.test",
        subject: "New subject",
        text: "Unsaved content",
      },
      saved.id,
      contracts.draftSnapshot(saved),
    );
    assert.equal(result, null);
    assert.equal(model.notice.peek(), "");
    assert.equal(model.error.peek(), "Workspace storage is full.");
    assert.deepEqual(model.messages.peek(), [saved]);
  } finally {
    model[Symbol.dispose]();
  }
});

test("legacy recovered edits require review before any draft write", async () => {
  const saved = message("legacy-draft", "drafts");
  let writes = 0;
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.editDraft) {
        writes++;
        throw new Error("No edit authorized");
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    const result = await model.saveDraft(
      { ...contracts.draftSnapshot(saved), text: "Recovered changes" },
      saved.id,
    );
    assert.equal(result, null);
    assert.equal(writes, 0);
    assert.equal(model.draftConflict.peek(), true);
    assert.match(model.error.peek()!, /Review the saved version/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a draft creation cannot dispatch with cookies resolved after its mailbox context was replaced", async () => {
  let finish!: (headers: Record<string, string>) => void,
    started!: () => void,
    requests = 0;
  const held = new Promise<Record<string, string>>((done) => {
    finish = done;
  });
  const entered = new Promise<void>((done) => {
    started = done;
  });
  const model = new MailModel(
    createApiClient({
      baseUrl: "",
      headers: () => {
        started();
        return held;
      },
      fetch: async () => {
        requests++;
        throw new Error("No request expected");
      },
    }),
  );
  try {
    model.status.value = "ready";
    const pending = model.saveDraft(
      {
        mailboxId: "box",
        to: "recipient@example.test",
        subject: "Private draft",
        text: "Old account text",
      },
      undefined,
      undefined,
      "00000000-0000-4000-8000-000000000001",
    );
    await entered;
    model.reset();
    finish({ Cookie: "new-account" });
    assert.equal(await pending, null);
    assert.equal(requests, 0);
    assert.equal(model.messages.peek().length, 0);
  } finally {
    model[Symbol.dispose]();
  }
});

test("human save transmits the observed snapshot even when newer content is already cached", async () => {
  const observed = message("shared-draft", "drafts"),
    latest = { ...observed, text: "Peer saved" };
  let writes = 0;
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.editDraft) {
        writes++;
        assert.deepEqual(
          (input.body as { expected: unknown }).expected,
          contracts.draftSnapshot(observed),
        );
        throw new ApiError(409, "conflict", "Draft changed elsewhere.");
      }
      if (endpoint === contracts.getMail) return { message: latest };
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.messages.value = [latest];
    const result = await model.saveDraft(
      { ...contracts.draftSnapshot(observed), text: "Unsaved local" },
      observed.id,
      contracts.draftSnapshot(observed),
    );
    assert.equal(result, null);
    assert.equal(writes, 1);
    assert.equal(model.draftConflict.peek(), true);
    assert.equal((await model.readDraft(observed.id))?.text, "Peer saved");
    assert.equal(writes, 1);
    assert.deepEqual(model.messages.peek(), [latest]);
  } finally {
    model[Symbol.dispose]();
  }
});

test("changing folders during initialization refetches the actual requested folder", async () => {
  let resolve!: (value: unknown) => void, started!: () => void;
  const pending = new Promise((done) => {
    resolve = done;
  });
  const requested = new Promise<void>((done) => {
    started = done;
  });
  const queries: unknown[] = [];
  const draft = message("saved-before-sign-out", "drafts");
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.listMail) {
        queries.push(input.query);
        if (queries.length === 1) {
          started();
          return pending;
        }
        return { messages: [draft], nextCursor: null };
      }
      return initial(endpoint);
    }),
  );
  try {
    const loading = model.load();
    await requested;
    model.folder.value = "drafts";
    resolve({ messages: [message("old-inbox")], nextCursor: "old-cursor" });
    await loading;
    assert.equal(model.listing.peek(), true);
    assert.equal(model.nextCursor.peek(), null);
    await new Promise((done) => setTimeout(done, 250));
    assert.deepEqual(queries, [
      { folder: "inbox", body: "preview" },
      { folder: "drafts", body: "preview" },
    ]);
    assert.deepEqual(model.filtered.peek(), [draft]);
    assert.equal(model.listing.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("Delete forever keeps the reader through definite history progress and stops at an unknown outcome", async () => {
  const kept = message("long-history", "trash");
  let calls = 0,
    fail = false;
  const model = new MailModel(
    apiWith((endpoint) => {
      if (endpoint === contracts.deleteMailForever) {
        calls++;
        assert.equal(model.selected.peek()?.id, kept.id);
        if (calls === 1) return { deleted: false, more: true };
        assert.equal(model.notice.peek(), "Removing draft history…");
        if (fail) throw new ApiError(503, "unavailable", "Unknown deletion outcome.");
        return { deleted: true, more: false };
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.messages.value = [kept];
    model.open(kept);
    fail = true;
    assert.equal(await model.deleteForever(kept.id), false);
    assert.equal(calls, 2, "An unknown response cannot trigger a third DELETE");
    assert.equal(model.selected.peek()?.id, kept.id);
    assert.match(model.notice.peek(), /did not finish/);
    calls = 0;
    fail = false;
    assert.equal(await model.deleteForever(kept.id), true);
    assert.equal(calls, 2);
    assert.equal(model.selected.peek(), null);
    assert.equal(model.messages.peek().length, 0);
  } finally {
    model[Symbol.dispose]();
  }
});

test("Trash continuations stop on workspace reset and an unfinished page cap never reports completion", async () => {
  for (const empty of [false, true]) {
    let calls = 0,
      reset = false;
    const model = new MailModel(
      apiWith((endpoint) => {
        if (endpoint === (empty ? contracts.emptyTrash : contracts.deleteMailForever)) {
          calls++;
          if (reset) model.reset();
          return empty ? { deleted: 0, kept: 0, more: true } : { deleted: false, more: true };
        }
        return initial(endpoint);
      }),
    );
    try {
      await model.load();
      model.messages.value = [message("kept", "trash")];
      const invoke = () => (empty ? model.emptyTrash("workspace") : model.deleteForever("kept"));
      assert.equal(await invoke(), false);
      assert.equal(calls, 40);
      assert.match(model.error.peek()!, /More .* remains/);
      assert.doesNotMatch(model.notice.peek(), /deleted forever/);
      assert.equal(model.messages.peek().length, 1);
      calls = 0;
      reset = true;
      await invoke();
      assert.equal(calls, 1);
      assert.equal(model.notice.peek(), "");
      assert.equal(model.messages.peek().length, 0);
    } finally {
      model[Symbol.dispose]();
    }
  }
});

test("start-up reads begin together and a raced empty category list is read again", async () => {
  const started: Endpoint[] = [];
  let categoryReads = 0,
    mailboxesDone = false;
  const seeded = [{ id: "invoices", name: "Invoices", description: "Bills", color: "rose" }];
  const model = new MailModel(
    apiWith(async (endpoint) => {
      started.push(endpoint);
      if (endpoint === contracts.listMailboxes) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        mailboxesDone = true;
      }
      if (endpoint === contracts.listCategories) {
        categoryReads++;
        // The first read answers before the mailbox read has seeded categories.
        return { categories: mailboxesDone ? seeded : [] };
      }
      if (endpoint === contracts.workspaceStorage) return { usedBytes: 0, limitBytes: 1 };
      return initial(endpoint);
    }),
  );
  try {
    const loading = model.load();
    assert.ok(started.includes(contracts.listMailboxes));
    assert.ok(started.includes(contracts.listMail));
    assert.ok(started.includes(contracts.listCategories));
    await loading;
    assert.equal(model.status.peek(), "ready");
    assert.equal(categoryReads, 2);
    assert.deepEqual(model.categories.peek(), seeded);
  } finally {
    model[Symbol.dispose]();
  }
});

test("bulk changes update every returned message, close a moved reader and name skipped mail", async () => {
  const rows = [message("a"), message("b"), message("c")];
  const bodies: unknown[] = [];
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.listMail) return { messages: rows, nextCursor: null };
      if (endpoint === contracts.bulkUpdateMail) {
        bodies.push(input.body);
        return {
          messages: [
            { id: "a", folder: "trash" },
            { id: "b", folder: "trash" },
          ],
          skipped: [{ id: "c", reason: "Resolve delivery before changing this message." }],
        };
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.open(rows[0]!);
    assert.equal(await model.bulkPatch(["a", "b", "c"], { folder: "trash" }), 2);
    assert.deepEqual(bodies, [{ ids: ["a", "b", "c"], patch: { folder: "trash" } }]);
    assert.deepEqual(
      model.filtered.peek().map((m) => m.id),
      ["c"],
    );
    assert.equal(model.selectedId.peek(), null);
    // The slim reply merges into the held rows; their bodies stay.
    assert.equal(model.messages.peek().find((m) => m.id === "a")?.text, "a");
    assert.match(model.notice.peek(), /^Skipped 1 message\. Resolve delivery/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("Empty spam pages through the Spam endpoint and names Spam in its errors; one-click unsubscribe reports the outcome", async () => {
  let spam = [message("junk", "spam"), message("more-junk", "spam")];
  const calls: string[] = [];
  let failing = false;
  const model = new MailModel(
    apiWith((endpoint, input) => {
      if (endpoint === contracts.listMail) return { messages: spam, nextCursor: null };
      if (endpoint === contracts.emptyTrash) throw new Error("Trash must not be emptied");
      if (endpoint === contracts.emptySpam) {
        calls.push(`spam:${(input.body as { workspaceId: string }).workspaceId}`);
        if (failing) throw new ApiError(409, "conflict", "Cleanup did not finish.");
        spam = [];
        return { deleted: 2, kept: 0, more: false };
      }
      if (endpoint === contracts.unsubscribeMail) {
        calls.push(`unsubscribe:${(input.params as { id: string }).id}`);
        if (failing) throw new ApiError(502, "bad_gateway", "The sender didn’t answer.");
        return { unsubscribed: true };
      }
      return initial(endpoint);
    }),
  );
  try {
    await model.load();
    model.folder.value = "spam";
    model.messages.value = spam;
    model.open(spam[0]!);
    assert.equal(await model.emptySpam("workspace"), true);
    assert.deepEqual(model.messages.peek(), []);
    assert.equal(model.selectedId.peek(), null);
    assert.equal(model.notice.peek(), "2 messages deleted forever.");
    failing = true;
    assert.equal(await model.emptySpam("workspace"), false);
    assert.equal(model.notice.peek(), "Cleanup did not finish. Review Spam before continuing.");
    assert.equal(await model.unsubscribe("news"), false);
    assert.equal(model.error.peek(), "The sender didn’t answer.");
    failing = false;
    assert.equal(await model.unsubscribe("news"), true);
    assert.equal(model.notice.peek(), "Unsubscribed.");
    assert.deepEqual(calls, [
      "spam:workspace",
      "spam:workspace",
      "unsubscribe:news",
      "unsubscribe:news",
    ]);
  } finally {
    model[Symbol.dispose]();
  }
});
