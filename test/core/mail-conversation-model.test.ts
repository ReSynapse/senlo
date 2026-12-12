import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import { mailSchema, type Mail } from "../../src/core/contracts/mail.ts";
import { MailModel } from "../../src/core/models/mail.ts";
import { MailConversationsModel } from "../../src/core/models/mail-conversations.ts";

function message(id: string): Mail {
  return mailSchema.parse({
    id,
    mailboxId: "box",
    from: "sender@example.test",
    to: "owner@example.test",
    senderName: "Sender",
    subject: "Conversation",
    text: id,
    folder: "inbox",
    originFolder: "inbox",
    unread: false,
    starred: false,
    categoryId: null,
    confidence: null,
    classificationModel: null,
    receivedAt: "2026-10-24T12:00:00Z",
    replyToId: null,
    isDemo: false,
    deliveryState: "idle",
  });
}
const descriptor = {
  id: "a".repeat(64),
  linked: true,
  participants: ["owner@example.test", "sender@example.test"],
  parentMailId: null,
};
const json = (body: unknown) => new Response(JSON.stringify(body));
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("conversation history ignores late reads from another selection or workspace", async () => {
  const pending: { url: string; resolve: (value: Response) => void }[] = [];
  const api = createApiClient({
    baseUrl: "https://example.test",
    fetch: (url) => new Promise((resolve) => pending.push({ url: String(url), resolve })),
  });
  const a = message("a"),
    b = message("b");
  const context = signal<string | null>("workspace-a"),
    messages = signal([a, b]),
    selectedId = signal<string | null>("a"),
    status = signal<"ready">("ready");
  const model = new MailConversationsModel(
    api,
    { messages, filtered: messages, selectedId, status },
    context,
  );
  try {
    await tick();
    selectedId.value = "b";
    await tick();
    pending
      .find((row) => row.url.endsWith("/a/conversation"))!
      .resolve(json({ conversation: descriptor, messages: [a], nextCursor: null }));
    await tick();
    assert.deepEqual(model.messages.peek(), []);
    pending
      .find((row) => row.url.endsWith("/b/conversation"))!
      .resolve(json({ conversation: descriptor, messages: [b], nextCursor: "b" }));
    await tick();
    assert.equal(model.messages.peek()[0]!.id, "b");
    const earlier = model.earlier();
    await tick();
    context.value = "workspace-b";
    pending
      .find((row) => row.url.includes("cursor=b"))!
      .resolve(json({ conversation: descriptor, messages: [a], nextCursor: null }));
    await earlier;
    assert.deepEqual(model.messages.peek(), []);
    assert.equal(model.loadingEarlier.peek(), false);
    assert.equal(model.selected.peek(), null);
  } finally {
    model[Symbol.dispose]();
  }
});

test("earlier pages prepend without duplicates and unread changes preserve loaded history", async () => {
  const a = message("a"),
    b = message("b");
  let historyReads = 0;
  const api = createApiClient({
    baseUrl: "https://example.test",
    fetch: async (url) => {
      if (String(url).includes("conversation-descriptors"))
        return json({ conversations: [{ mailId: "b", conversation: descriptor }] });
      historyReads++;
      return json({
        conversation: descriptor,
        messages: String(url).includes("cursor=b") ? [a, b] : [b],
        nextCursor: String(url).includes("cursor=b") ? null : "b",
      });
    },
  });
  const messages = signal([b]),
    selectedId = signal<string | null>("b"),
    status = signal<"ready">("ready"),
    context = signal<string | null>("workspace");
  const model = new MailConversationsModel(
    api,
    { messages, filtered: messages, selectedId, status },
    context,
  );
  try {
    await tick();
    await model.earlier();
    assert.deepEqual(
      model.messages.peek().map((row) => row.id),
      ["a", "b"],
    );
    messages.value = [{ ...b, unread: true }];
    await tick();
    assert.equal(historyReads, 2);
    assert.deepEqual(
      model.messages.peek().map((row) => row.id),
      ["a", "b"],
    );
    assert.equal(model.nextCursor.peek(), null);
  } finally {
    model[Symbol.dispose]();
  }
});

test("new workspace authority cannot group rows loaded in the previous workspace before the UI loader runs", async () => {
  const context = signal<string | null>("first");
  const reads: { scope: string | null; ids: string[] }[] = [];
  const api = createApiClient({
    baseUrl: "https://example.test",
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/mailboxes")
        return json({ mailboxes: [], classificationAvailable: false, deliveryMode: "local" });
      if (path === "/api/mail")
        return json({ messages: [message(context.peek()!)], nextCursor: null });
      if (path === "/api/categories") return json({ categories: [] });
      if (path === "/api/storage") return json({ usedBytes: 0, quotaBytes: 1000000 });
      if (path === "/api/mail/conversation-descriptors") {
        const body = JSON.parse(String(init?.body)) as { ids: string[] };
        reads.push({ scope: context.peek(), ids: body.ids });
        return json({ conversations: [] });
      }
      throw new Error("Unexpected read");
    },
  });
  const mail = new MailModel(api, context);
  const grouping = new MailConversationsModel(api, mail, mail.readyContext);
  try {
    await mail.load();
    await tick();
    assert.deepEqual(reads, [{ scope: "first", ids: ["first"] }]);
    context.value = "second";
    assert.equal(mail.readyContext.peek(), null);
    assert.equal(mail.status.peek(), "idle");
    assert.deepEqual(mail.messages.peek(), []);
    await tick();
    assert.equal(reads.length, 1, "No dependent read may precede the new mailbox load");
    await mail.load();
    await tick();
    assert.deepEqual(reads, [
      { scope: "first", ids: ["first"] },
      { scope: "second", ids: ["second"] },
    ]);
    context.value = null;
    await mail.load();
    await tick();
    assert.equal(reads.length, 2);
    assert.equal(mail.readyContext.peek(), null);
    assert.deepEqual(mail.messages.peek(), []);
  } finally {
    grouping[Symbol.dispose]();
    mail[Symbol.dispose]();
  }
});

test("descriptors are asked once per row, in parallel batches, and merged as rows arrive", async () => {
  const posts: { ids: string[]; resolve: () => void }[] = [];
  const api = createApiClient({
    baseUrl: "https://example.test",
    fetch: (url, init) => {
      const ids = (JSON.parse(String(init?.body)) as { ids: string[] }).ids;
      return new Promise((resolve) =>
        posts.push({
          ids,
          resolve: () =>
            resolve(
              json({
                conversations: ids.map((mailId) => ({
                  mailId,
                  conversation: descriptor,
                })),
              }),
            ),
        }),
      );
    },
  });
  const rows = Array.from({ length: 60 }, (_, at) => message(`m${at}`));
  const messages = signal(rows),
    selectedId = signal<string | null>(null),
    status = signal<"ready">("ready"),
    context = signal<string | null>("workspace");
  const model = new MailConversationsModel(
    api,
    { messages, filtered: messages, selectedId, status },
    context,
  );
  try {
    await tick();
    // Both batches are in flight before either answers.
    assert.deepEqual(
      posts.map((post) => post.ids.length),
      [50, 10],
    );
    for (const post of posts) post.resolve();
    await tick();
    await tick();
    assert.equal(model.descriptions.peek().size, 60);
    messages.value = [message("new"), ...rows, { ...rows[0]!, unread: true }].slice(0, 61);
    await tick();
    assert.deepEqual(
      posts.slice(2).map((post) => post.ids),
      [["new"]],
    );
    posts[2]!.resolve();
    await tick();
    await tick();
    assert.equal(model.descriptions.peek().size, 61);
  } finally {
    model[Symbol.dispose]();
  }
});

test("an open thread reads again only when its own rows change, and stays on screen meanwhile", async () => {
  const a = message("a"),
    b = { ...message("b"), receivedAt: "2026-10-24T13:00:00Z" },
    other = message("other");
  const history: ((value: Response) => void)[] = [];
  const api = createApiClient({
    baseUrl: "https://example.test",
    fetch: (url, init) => {
      if (String(url).includes("conversation-descriptors")) {
        const ids = (JSON.parse(String(init?.body)) as { ids: string[] }).ids;
        return Promise.resolve(
          json({
            conversations: ids.map((mailId) => ({
              mailId,
              conversation: mailId === "other" ? { ...descriptor, id: "b".repeat(64) } : descriptor,
            })),
          }),
        );
      }
      return new Promise((resolve) => history.push(resolve));
    },
  });
  const messages = signal([a]),
    selectedId = signal<string | null>("a"),
    status = signal<"ready">("ready"),
    context = signal<string | null>("workspace");
  const model = new MailConversationsModel(
    api,
    { messages, filtered: messages, selectedId, status },
    context,
  );
  try {
    await tick();
    await tick();
    history.shift()!(json({ conversation: descriptor, messages: [a], nextCursor: null }));
    await tick();
    assert.equal(model.status.peek(), "ready");
    // An unrelated row and a flag change on the open row read nothing.
    messages.value = [a, other];
    await tick();
    messages.value = [{ ...a, starred: true }, other];
    await tick();
    assert.equal(history.length, 0);
    // A new reply in the thread reads it again; the history stays meanwhile.
    messages.value = [b, { ...a, starred: true }, other];
    await tick();
    await tick();
    assert.equal(history.length, 1);
    assert.equal(model.status.peek(), "ready");
    assert.deepEqual(
      model.messages.peek().map((row) => row.id),
      ["a"],
    );
    history.shift()!(json({ conversation: descriptor, messages: [a, b], nextCursor: null }));
    await tick();
    assert.deepEqual(
      model.messages.peek().map((row) => row.id),
      ["a", "b"],
    );
  } finally {
    model[Symbol.dispose]();
  }
});
