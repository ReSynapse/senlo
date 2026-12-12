import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import type { ApiClient } from "../../src/core/api/client.ts";
import type { Endpoint } from "../../src/core/api/endpoint.ts";
import * as contracts from "../../src/core/contracts/mail.ts";
import { MailModel } from "../../src/core/models/mail.ts";
import { compositionForMessage } from "../../src/core/models/composer.ts";
import { createQueryClient } from "../../src/core/query/client.ts";
import { mailKeys } from "../../src/core/query/keys.ts";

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

/** A fake server holding rows by folder that counts list reads per folder. */
function server(rows: contracts.Mail[]) {
  const reads: string[] = [];
  let hold: Promise<void> | null = null;
  const api = {
    call: async (endpoint: Endpoint, input: Record<string, unknown> = {}) => {
      if (endpoint === contracts.listMailboxes)
        return { mailboxes: [], classificationAvailable: false, deliveryMode: "local" };
      if (endpoint === contracts.listCategories) return { categories: [] };
      if (endpoint === contracts.listEvents) return { events: [], nextCursor: null };
      if (endpoint === contracts.workspaceStorage) throw new Error("No usage reading");
      if (endpoint === contracts.listMail) {
        const folder = (input.query as { folder: string }).folder;
        reads.push(folder);
        const snapshot = rows.filter((row) => row.folder === folder);
        if (hold) await hold;
        return { messages: snapshot, nextCursor: null };
      }
      if (endpoint === contracts.updateMail) {
        const id = (input.params as { id: string }).id,
          body = input.body as Partial<contracts.Mail>;
        rows = rows.map((row) => (row.id === id ? { ...row, ...body } : row));
        return { message: rows.find((row) => row.id === id) };
      }
      if (endpoint === contracts.loadDemo) return {};
      throw new Error(`Unexpected endpoint ${endpoint.path}`);
    },
  } as ApiClient;
  return {
    api,
    reads,
    holdLists() {
      let release!: () => void;
      hold = new Promise((done) => {
        release = done;
      });
      return () => {
        hold = null;
        release();
      };
    },
  };
}
const debounce = () => new Promise((done) => setTimeout(done, 250));
const ids = (model: MailModel) => model.filtered.peek().map((row) => row.id);

test("a revisited folder shows its cached rows at once without another read", async () => {
  const fake = server([message("a"), message("old", "trash")]);
  const model = new MailModel(fake.api, undefined, createQueryClient({ gcTime: Infinity }));
  try {
    await model.load();
    model.folder.value = "trash";
    await debounce();
    assert.deepEqual(ids(model), ["old"]);
    model.folder.value = "inbox";
    // Synchronous: no loading state and no request inside the fresh window.
    assert.deepEqual(ids(model), ["a"]);
    assert.equal(model.listing.peek(), false);
    await debounce();
    assert.deepEqual(fake.reads, ["inbox", "trash"]);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a remounted mailbox is ready from the shared cache before any request", async () => {
  const fake = server([message("a")]);
  const queries = createQueryClient({ gcTime: Infinity }),
    context = signal<string | null>("user:workspace:owner");
  const first = new MailModel(fake.api, context, queries);
  await first.load();
  first[Symbol.dispose]();
  const second = new MailModel(fake.api, context, queries);
  try {
    const loading = second.load();
    assert.equal(second.status.peek(), "ready");
    assert.deepEqual(ids(second), ["a"]);
    await loading;
    await debounce();
    assert.deepEqual(fake.reads, ["inbox"]);
  } finally {
    second[Symbol.dispose]();
  }
});

test("a confirmed write keeps the visible folder cached and revalidates the others", async () => {
  const fake = server([message("a"), message("b"), message("old", "trash")]);
  const model = new MailModel(fake.api, undefined, createQueryClient({ gcTime: Infinity }));
  try {
    await model.load();
    model.folder.value = "trash";
    await debounce();
    model.folder.value = "inbox";
    assert.equal(await model.patch("a", { folder: "trash" }), true);
    assert.deepEqual(ids(model), ["b"]);
    model.folder.value = "trash";
    // Stale rows show first; the revalidation brings the moved message.
    assert.deepEqual(ids(model), ["old"]);
    await debounce();
    assert.deepEqual(ids(model).sort(), ["a", "old"]);
    model.folder.value = "inbox";
    assert.deepEqual(ids(model), ["b"]);
    await debounce();
    assert.deepEqual(fake.reads, ["inbox", "trash", "trash"]);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a list read that overlapped a confirmed write reads again before it is cached", async () => {
  const fake = server([message("a"), message("b")]);
  const queries = createQueryClient({ gcTime: Infinity });
  const model = new MailModel(fake.api, undefined, queries);
  try {
    await model.load();
    const release = fake.holdLists();
    const refresh = model.refreshMail();
    await model.patch("a", { folder: "trash" });
    release();
    await refresh;
    assert.deepEqual(fake.reads, ["inbox", "inbox", "inbox"]);
    const cached = queries.getQueryData<{ messages: contracts.Mail[] }>(
      mailKeys.list("local", JSON.stringify({ folder: "inbox" })),
    );
    assert.deepEqual(
      cached?.messages.map((row) => row.id),
      ["b"],
    );
  } finally {
    model[Symbol.dispose]();
  }
});

test("cached rows never answer a different account or workspace", async () => {
  const fake = server([message("a")]);
  const queries = createQueryClient({ gcTime: Infinity }),
    context = signal<string | null>("user:one:owner");
  const model = new MailModel(fake.api, context, queries);
  try {
    await model.load();
    context.value = "user:two:owner";
    const loading = model.load();
    assert.equal(model.status.peek(), "loading");
    await loading;
    assert.deepEqual(fake.reads, ["inbox", "inbox"]);
    assert.ok(queries.getQueryData(mailKeys.mailboxes("user:one:owner")));
    assert.ok(queries.getQueryData(mailKeys.mailboxes("user:two:owner")));
  } finally {
    model[Symbol.dispose]();
  }
});

test("sample mail and Refresh read the server even inside the fresh window", async () => {
  const fake = server([message("a")]);
  const model = new MailModel(fake.api, undefined, createQueryClient({ gcTime: Infinity }));
  try {
    await model.load();
    await model.demo();
    await model.refreshMail();
    assert.deepEqual(fake.reads, ["inbox", "inbox", "inbox"]);
  } finally {
    model[Symbol.dispose]();
  }
});

/** Inbox rows newest first, served 2 per page with id cursors, as the server pages. */
function pagedServer(initialRows: contracts.Mail[]) {
  let rows = initialRows;
  const reads: string[] = [];
  let unread = 0;
  const api = {
    call: async (endpoint: Endpoint, input: Record<string, unknown> = {}) => {
      if (endpoint === contracts.listMailboxes) {
        reads.push("mailboxes");
        return {
          mailboxes: [],
          classificationAvailable: false,
          deliveryMode: "local",
          inboxUnread: unread,
        };
      }
      if (endpoint === contracts.listCategories) return { categories: [] };
      if (endpoint === contracts.workspaceStorage) throw new Error("No usage reading");
      if (endpoint === contracts.listMail) {
        const query = input.query as { folder?: string; cursor?: string; q?: string };
        reads.push(`${query.folder ?? "search"}${query.cursor ? `>${query.cursor}` : ""}`);
        const listed = rows.filter((row) => !query.folder || row.folder === query.folder);
        const from = query.cursor ? listed.findIndex((row) => row.id === query.cursor) + 1 : 0;
        const page = listed.slice(from, from + 2);
        return {
          messages: page,
          nextCursor: listed.length > from + 2 ? page.at(-1)!.id : null,
        };
      }
      if (endpoint === contracts.updateMail) {
        const id = (input.params as { id: string }).id,
          body = input.body as Partial<contracts.Mail>;
        rows = rows.map((row) => (row.id === id ? { ...row, ...body } : row));
        return { message: rows.find((row) => row.id === id) };
      }
      throw new Error(`Unexpected endpoint ${endpoint.path}`);
    },
  } as ApiClient;
  return {
    api,
    reads,
    set rows(next: contracts.Mail[]) {
      rows = next;
    },
    set unread(count: number) {
      unread = count;
    },
  };
}
const at = (row: contracts.Mail, minute: number) => ({
  ...row,
  receivedAt: `2026-10-09T00:${String(minute).padStart(2, "0")}:00.000Z`,
});
/** Ages every cached entry past the fresh window. */
function age(queries: ReturnType<typeof createQueryClient>) {
  for (const entry of queries.getQueryCache().getAll())
    queries.setQueryData(entry.queryKey, entry.state.data, { updatedAt: Date.now() - 60_000 });
}

test("a focus refresh waits out the fresh window, then merges the first page and keeps older pages", async () => {
  const inbox = [
    at(message("d"), 4),
    at(message("c"), 3),
    at(message("b"), 2),
    at(message("a"), 1),
  ];
  const fake = pagedServer(inbox);
  const queries = createQueryClient({ gcTime: Infinity });
  const model = new MailModel(fake.api, undefined, queries);
  try {
    await model.load();
    await model.more();
    assert.deepEqual(ids(model), ["d", "c", "b", "a"]);
    const reads = fake.reads.length;
    await model.refreshMail({ ifStale: true });
    assert.equal(fake.reads.length, reads, "Inside the fresh window a focus reads nothing");
    fake.rows = [at(message("e"), 5), ...inbox];
    age(queries);
    await model.refreshMail({ ifStale: true });
    assert.deepEqual(fake.reads.slice(reads).sort(), ["inbox", "mailboxes"]);
    // The fresh first page (e, d) replaces what it covers; c, b, a stay loaded.
    assert.deepEqual(ids(model), ["e", "d", "c", "b", "a"]);
    assert.equal(model.nextCursor.peek(), null);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a folder switch reads at once while search waits for a pause in typing", async () => {
  const fake = server([message("a"), message("old", "trash")]);
  const model = new MailModel(fake.api, undefined, createQueryClient({ gcTime: Infinity }));
  try {
    await model.load();
    model.folder.value = "trash";
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(fake.reads, ["inbox", "trash"]);
    model.folder.value = "inbox";
    model.query.value = "o";
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(fake.reads, ["inbox", "trash"]);
    await debounce();
    assert.deepEqual(fake.reads, ["inbox", "trash", "inbox"]);
  } finally {
    model[Symbol.dispose]();
  }
});

test("marking one message read leaves unrelated cached lists fresh and the count cached", async () => {
  const fake = server([{ ...message("a"), unread: true }, message("old", "trash")]);
  const queries = createQueryClient({ gcTime: Infinity });
  const model = new MailModel(fake.api, undefined, queries);
  const key = (filters: object) => mailKeys.list("local", JSON.stringify(filters));
  try {
    await model.load();
    model.folder.value = "trash";
    await debounce();
    model.folder.value = "inbox";
    model.inboxUnread.value = 1;
    await model.markRead("a");
    assert.equal(model.inboxUnread.peek(), 0);
    assert.equal(queries.getQueryState(key({ folder: "trash" }))?.isInvalidated, false);
    assert.equal(queries.getQueryState(key({ folder: "inbox" }))?.isInvalidated, false);
    assert.equal(
      queries.getQueryData<{ inboxUnread?: number }>(mailKeys.mailboxes("local"))?.inboxUnread,
      0,
    );
    // Archiving it changes what Archive lists.
    await model.patch("a", { folder: "trash" });
    assert.equal(queries.getQueryState(key({ folder: "trash" }))?.isInvalidated, true);
  } finally {
    model[Symbol.dispose]();
  }
});

test("an opened preview row shows only once its whole body arrives, read once", async () => {
  const whole = { ...message("long"), text: "The whole body." };
  const unreadWhole = { ...message("unread"), text: "Another whole body.", unread: true };
  const calls: string[] = [];
  const api = {
    call: async (endpoint: Endpoint, input: Record<string, unknown> = {}) => {
      if (endpoint === contracts.listMailboxes)
        return { mailboxes: [], classificationAvailable: false, deliveryMode: "local" };
      if (endpoint === contracts.listCategories) return { categories: [] };
      if (endpoint === contracts.workspaceStorage) throw new Error("No usage reading");
      if (endpoint === contracts.listEvents) return { events: [], nextCursor: null };
      if (endpoint === contracts.listMail) {
        calls.push(`list:${(input.query as { body?: string }).body}`);
        return {
          messages: [
            { ...unreadWhole, text: "Another", preview: true },
            { ...whole, text: "The", preview: true },
          ],
          nextCursor: null,
        };
      }
      const id = (input.params as { id: string }).id;
      if (endpoint === contracts.getMail) {
        calls.push(`get:${id}`);
        return { message: whole };
      }
      if (endpoint === contracts.updateMail) {
        calls.push(`patch:${id}`);
        return { message: { ...unreadWhole, unread: false } };
      }
      throw new Error(`Unexpected endpoint ${endpoint.path}`);
    },
  } as ApiClient;
  const model = new MailModel(api, undefined, createQueryClient({ gcTime: Infinity }));
  try {
    await model.load();
    model.open(model.messages.peek()[1]!);
    assert.equal(model.selected.peek(), null);
    assert.equal(model.opening.peek(), true);
    await debounce();
    assert.equal(model.selected.peek()?.text, "The whole body.");
    assert.equal(model.opening.peek(), false);
    // An unread row's mark-read reply is the whole message; no separate read.
    model.open(model.messages.peek()[0]!);
    await debounce();
    assert.equal(model.selected.peek()?.text, "Another whole body.");
    assert.deepEqual(calls, ["list:preview", "get:long", "patch:unread"]);
    assert.throws(() => compositionForMessage({ ...whole, preview: true }, []), /still opening/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a list read that never answers (sent as the laptop slept) fails and frees the next refresh", async (t) => {
  const fake = server([message("a")]);
  let hang = false;
  const api = {
    call: (endpoint: Endpoint, input: Record<string, unknown> = {}) => {
      if (!hang || endpoint !== contracts.listMail) return fake.api.call(endpoint, input as never);
      // Like a request on a connection that died in sleep: no answer until aborted.
      const signal = input.signal as AbortSignal;
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        ),
      );
    },
  } as ApiClient;
  const model = new MailModel(api, undefined, createQueryClient({ gcTime: Infinity }));
  try {
    await model.load();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    hang = true;
    const stuck = model.refreshMail();
    await Promise.resolve();
    assert.equal(model.refreshing.peek(), true);
    t.mock.timers.tick(30_000);
    await stuck;
    assert.equal(model.refreshing.peek(), false, "a hung read no longer blocks refreshes");
    assert.equal(model.error.peek(), "Could not reach the server.");
    hang = false;
    await model.refreshMail();
    assert.deepEqual(fake.reads, ["inbox", "inbox"]);
  } finally {
    t.mock.timers.reset();
    model[Symbol.dispose]();
  }
});
