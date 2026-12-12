import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import {
  betterAuthPort,
  type AuthPort,
  type BetterAuthClientLike,
} from "../../src/core/auth/port.ts";
import type { Mail } from "../../src/core/contracts/mail.ts";
import { MobileMailboxModel } from "../../src/core/models/mobile-mailbox.ts";
import { SessionModel } from "../../src/core/models/session.ts";
import type { NativeFilesPort, NativeSelectedFile } from "../../src/core/models/native-files.ts";

const message: Mail = {
  id: "conversation",
  mailboxId: "box",
  from: "sender@example.test",
  to: "owner@senlo.me",
  senderName: "Sender",
  subject: "A conversation",
  text: "Private mail",
  folder: "inbox",
  originFolder: "inbox",
  unread: false,
  starred: false,
  categoryId: null,
  confidence: null,
  classificationModel: null,
  receivedAt: "2026-10-10T10:00:00Z",
  replyToId: null,
  isDemo: true,
  deliveryState: "idle",
  sendRevision: 0,
  spamVerdict: "unknown",
  spamSource: "none",
  spamRevision: 0,
  spamClassifiedAt: null,
};
const event = {
  id: "event",
  revision: 1,
  title: "A linked event",
  start: "2026-10-10T12:00:00Z",
  end: "2026-10-10T12:30:00Z",
  timezone: "Europe/Brussels",
  location: "",
  attendees: "",
  sourceMailId: message.id,
  isDemo: false,
};
const earlier: Mail = {
  ...message,
  id: "earlier",
  subject: "Earlier",
  text: "Earlier mail",
  receivedAt: "2026-10-09T10:00:00Z",
};
const thread = () => ({
  id: "a".repeat(64),
  linked: true,
  participants: [message.from],
  parentMailId: null,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => (resolve = yes));
  return { promise, resolve };
}
const json = (data: unknown) => new Response(JSON.stringify(data));
async function fixture(delay?: typeof fetch, filesPort?: NativeFilesPort) {
  const user = { id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true };
  let logouts = 0;
  const auth: AuthPort = {
    getSession: async () => user,
    signIn: async () => user,
    signUp: async () => user,
    signOut: async () => {
      logouts++;
    },
    requestPasswordReset: async () => {},
    resetPassword: async () => {},
    sendVerificationEmail: async () => {},
  };
  const context = signal<string | null>("owner:one"),
    storage = new Map<string, string>(),
    sendStorage = new Map<string, string>(),
    sendReady = signal<string | null>("owner:one"),
    session = new SessionModel(auth);
  await session.refresh();
  const writes: { path: string; body: Record<string, unknown> }[] = [];
  const reads: string[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    if (!init?.method || init.method === "GET") reads.push(String(url));
    const path = String(url).split("?")[0]!;
    // Describing conversations is a read that happens to POST its ids.
    if (path === "/api/mail/conversation-descriptors") {
      reads.push(path);
      const ids = (JSON.parse(String(init!.body)) as { ids: string[] }).ids;
      return json({
        conversations: ids.map((mailId) => ({ mailId, conversation: thread() })),
      });
    }
    if (path === `/api/mail/${message.id}/conversation`)
      return json({ conversation: thread(), messages: [earlier, message], nextCursor: null });
    if (init?.method === "POST" || init?.method === "PATCH" || init?.method === "PUT")
      writes.push({ path, body: JSON.parse(String(init.body)) });
    if (path === "/api/mailboxes")
      return json({
        mailboxes: [{ id: "box", address: "owner@senlo.me", name: "Owner" }],
        classificationAvailable: false,
        deliveryMode: "local",
      });
    if (path.endsWith("/attachments")) return json({ attachments: [] });
    if (path.endsWith("/send-attempts")) return json({ attempts: [], nextCursor: null });
    if (path === "/api/categories") return json({ categories: [] });
    if (path === "/api/mail") return json({ messages: [message], nextCursor: null });
    if (path === "/api/events") return json({ events: [event], nextCursor: null });
    if (path === "/api/events/event") return json({ event });
    if (path === "/api/mail/conversation" && delay) return delay(url, init);
    if (path === "/api/mail/conversation") return json({ message });
    if (path.startsWith("/api/mail/draft-creations/"))
      return json({
        replayed: false,
        message: {
          ...message,
          id: "saved",
          ...JSON.parse(String(init!.body)),
          text: JSON.parse(String(init!.body)).text,
          folder: "drafts",
          originFolder: "drafts",
        },
      });
    throw new Error(`Unexpected test path ${path}`);
  };
  const api = createApiClient({ baseUrl: "", fetch: fetcher });
  const model = new MobileMailboxModel(
    api,
    session,
    context,
    {
      read: (key) => storage.get(key) ?? null,
      write: (key, value) => {
        storage.set(key, value);
      },
      remove: (key) => {
        storage.delete(key);
      },
      clear: () => storage.clear(),
    },
    "Europe/Brussels",
    auth,
    "https://app.test/app?verified=1",
    filesPort,
    {
      recovery: {
        read: (key) => sendStorage.get(key) ?? null,
        write: (key, value) => {
          sendStorage.set(key, value);
        },
        remove: (key) => {
          sendStorage.delete(key);
        },
        clear: () => sendStorage.clear(),
      },
      newId: () => "00000000-0000-4000-8000-000000000001",
      context: sendReady,
      role: signal<string | undefined>("owner"),
      canManage: signal(true),
    },
  );
  while (model.mail.status.peek() === "loading")
    await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(model.mail.status.peek(), "ready");
  return {
    model,
    context,
    auth,
    session,
    storage,
    sendStorage,
    sendReady,
    writes,
    reads,
    logouts: () => logouts,
    dispose() {
      model[Symbol.dispose]();
      session[Symbol.dispose]();
    },
  };
}

test("native send authority can settle independently of retained composition and pending intent storage", async () => {
  const f = await fixture();
  try {
    f.model.compose();
    f.model.composer.to.value = "recipient@example.test";
    f.model.composer.subject.value = "Retain this draft";
    f.model.composer.body.value = "Keep its private body during account refresh.";
    assert.equal(f.model.composer.canSend.peek(), true);
    f.sendReady.value = null;
    assert.equal(f.model.sendIntents.context.peek(), null);
    assert.equal(f.model.composer.canSend.peek(), false);
    assert.equal(await f.model.saveComposition(true), false);
    assert.equal(f.model.composer.body.peek(), "Keep its private body during account refresh.");
    assert.equal(f.writes.length, 0);
    f.sendReady.value = "owner:one";
    assert.equal(f.model.composer.canSend.peek(), true);
    assert.equal(f.model.sendIntents.context.peek(), "owner:one");
    f.sendStorage.set("private-marker", "retained");
    assert.equal(await f.model.signOut("discard"), true);
    assert.equal(f.sendStorage.size, 0);
    assert.equal(f.model.sendIntents.context.peek(), null);
  } finally {
    f.dispose();
  }
});

test("native reply preparation preserves the source, partial save and explicit replacement", async () => {
  const f = await fixture();
  try {
    f.model.compose(message, true);
    assert.equal(f.model.composer.to.peek(), message.from);
    assert.equal(f.model.composer.replyId.peek(), message.id);
    assert.equal(f.model.composer.subject.peek(), "Re: A conversation");
    f.model.composer.body.value = "Unfinished reply";
    f.model.composer.close();
    f.model.compose();
    assert.equal(f.model.composer.opened.peek(), true);
    assert.equal(f.model.composer.body.peek(), "Unfinished reply");
    f.model.compose({ ...message, id: "different", subject: "Another thread" }, true);
    assert.equal(f.model.composer.subject.peek(), "Re: A conversation");
    assert.equal(f.model.replacement.peek()?.subject, "Re: Another thread");
    f.model.replaceComposition();
    assert.equal(f.model.composer.replyId.peek(), "different");
    f.model.composer.to.value = "";
    f.model.composer.body.value = "Still being written";
    assert.equal(f.model.composer.canSend.peek(), false);
    assert.equal(await f.model.composer.save(), true);
    assert.equal(f.writes[0]?.body.replyToId, "different");
    assert.equal(f.writes[0]?.body.to, "");
    assert.equal(f.model.composer.opened.peek(), false);
    assert.equal(f.storage.size, 0);
    f.model.compose({ ...message, folder: "drafts", deliveryState: "uncertain" });
    assert.equal(f.model.composer.opened.peek(), false);
    assert.match(f.model.mail.error.peek()!, /locked/);
  } finally {
    f.dispose();
  }
});

test("native send and save wait for file selection; cancelled context cannot publish a selection", async () => {
  const picked = deferred<NativeSelectedFile | null>();
  let disposed = 0;
  const f = await fixture(undefined, {
    pick: () => picked.promise,
    stage: async () => {
      throw new Error("Unexpected sharing");
    },
  });
  try {
    f.model.compose();
    f.model.composer.to.value = "recipient@example.test";
    f.model.composer.cc.value = "copy@example.test";
    f.model.composer.bcc.value = "private@example.test";
    f.model.composer.subject.value = "Files";
    f.model.composer.body.value = "Private file message";
    assert.equal(await f.model.saveComposition(false, true), true);
    await f.model.draftFiles.reload();
    const pending = f.model.draftFileActions.pick();
    assert.equal(f.model.filesBlockSend.peek(), true);
    assert.equal(await f.model.saveComposition(true), false);
    assert.equal(await f.model.saveComposition(), false);
    assert.match(f.model.composer.error.peek()!, /file work/);
    assert.equal(f.writes.filter((w) => w.path.endsWith("/send")).length, 0);
    assert.equal(f.model.composer.bcc.peek(), "private@example.test");
    f.context.value = null;
    picked.resolve({
      filename: "private.bin",
      type: "application/octet-stream",
      size: 1,
      read: async () => Uint8Array.of(0),
      dispose: async () => {
        disposed++;
      },
    });
    assert.equal(await pending, false);
    assert.ok(disposed > 0);
    assert.equal(f.model.draftFiles.files.peek().length, 0);
  } finally {
    f.dispose();
  }
});

test("native send waits for an error-free file list and uncertain delivery stays locked", async () => {
  const f = await fixture();
  try {
    f.model.compose({
      ...message,
      id: "saved",
      folder: "drafts",
      originFolder: "drafts",
      cc: "copy@example.test",
      bcc: "hidden@example.test",
    });
    await f.model.draftFiles.reload();
    f.model.draftFiles.status.value = "error";
    assert.equal(f.model.filesBlockSend.peek(), true);
    assert.equal(await f.model.saveComposition(true), false);
    assert.equal(f.writes.length, 0);
    assert.equal(f.model.composer.cc.peek(), "copy@example.test");
    f.model.composer.discard();
    f.model.compose({ ...message, folder: "drafts", deliveryState: "uncertain" });
    assert.equal(f.model.composer.opened.peek(), false);
    assert.match(f.model.mail.error.peek()!, /locked/);
  } finally {
    f.dispose();
  }
});

test("native context changes clear private views and keep only that workspace's recovery", async () => {
  const f = await fixture();
  try {
    f.model.compose();
    f.model.composer.body.value = "First workspace draft";
    f.context.value = null;
    assert.equal(f.model.mail.messages.peek().length, 0);
    assert.equal(f.model.mail.mailboxes.peek().length, 0);
    assert.equal(f.model.composer.body.peek(), "");
    assert.equal(f.model.composer.opened.peek(), false);
    f.context.value = "other:two";
    assert.equal(f.model.composer.active.peek(), false);
    f.context.value = "owner:one";
    assert.equal(f.model.composer.body.peek(), "First workspace draft");
    assert.equal(f.model.composer.active.peek(), true);
    assert.equal(f.model.composer.opened.peek(), false);
    assert.equal(f.model.back(), false);
    f.model.composer.resume();
    assert.equal(f.model.back(), true);
    assert.equal(f.model.composer.dirty.peek(), true);
  } finally {
    f.dispose();
  }
});

test("the native list settles on its account context and reloads after a switch", async () => {
  const f = await fixture();
  try {
    // Conversations, category suggestions and automations follow readyContext.
    assert.equal(f.model.mail.readyContext.peek(), "owner:one");
    f.context.value = "other:two";
    assert.equal(f.model.mail.readyContext.peek(), null);
    assert.equal(f.model.mail.messages.peek().length, 0);
    while (f.model.mail.status.peek() !== "ready")
      await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(f.model.mail.readyContext.peek(), "other:two");
    assert.equal(f.model.mail.messages.peek().length, 1);
  } finally {
    f.dispose();
  }
});

test("native Reply all uses canonical recipients and draft reopening retains incomplete private lists", async () => {
  const f = await fixture();
  try {
    f.model.compose(
      {
        ...message,
        headerTo: [message.to, "visible@example.test"],
        replyTo: ["replies@example.test"],
        cc: "copy@example.test, owner@senlo.me",
        bcc: "do-not-copy@example.test",
      },
      "all",
    );
    assert.equal(f.model.composer.to.peek(), "replies@example.test, visible@example.test");
    assert.equal(f.model.composer.cc.peek(), "copy@example.test");
    assert.equal(f.model.composer.bcc.peek(), "");
    f.model.composer.discard();
    f.model.compose({
      ...message,
      folder: "drafts",
      originFolder: "drafts",
      to: "unfinished",
      cc: "copy@",
      bcc: "hidden@",
    });
    assert.equal(f.model.composer.to.peek(), "unfinished");
    assert.equal(f.model.composer.cc.peek(), "copy@");
    assert.equal(f.model.composer.bcc.peek(), "hidden@");
    f.model.composer.bcc.value = "private change@";
    f.context.value = null;
    assert.equal(f.model.composer.bcc.peek(), "");
  } finally {
    f.dispose();
  }
});

test("native sign-out requires a save/discard choice and removes recovery only after success", async () => {
  const f = await fixture();
  try {
    f.model.compose();
    f.model.composer.body.value = "Keep this incomplete draft";
    assert.equal(await f.model.signOut(), false);
    assert.equal(f.logouts(), 0);
    assert.equal(f.model.signOutRequested.peek(), true);
    assert.equal(await f.model.signOut("save"), true);
    assert.equal(f.logouts(), 1);
    assert.equal(f.writes[0]?.body.text, "Keep this incomplete draft");
    assert.equal(f.storage.size, 0);
  } finally {
    f.dispose();
  }
});

test("a late native event/source read and verification cannot reopen another context", async () => {
  const source = deferred<Response>(),
    verification = deferred<void>();
  let sourceStarted = false;
  const f = await fixture(() => {
    sourceStarted = true;
    return source.promise;
  });
  try {
    f.auth.sendVerificationEmail = () => verification.promise;
    const confirming = f.model.sendVerification();
    const editing = f.model.editEvent(event.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sourceStarted, true);
    f.context.value = null;
    source.resolve(json({ message }));
    verification.resolve();
    assert.equal(await editing, false);
    assert.equal(await confirming, false);
    assert.equal(f.model.eventEditor.peek(), null);
    assert.equal(f.model.verificationNotice.peek(), "");
    assert.equal(f.model.verificationPending.peek(), false);
    assert.equal(f.model.mail.selectedId.peek(), null);
  } finally {
    f.dispose();
  }
});

test("explicit account refresh bypasses cookie cache while retaining cancellation", async () => {
  const controller = new AbortController();
  const port = betterAuthPort({
    getSession: async (input: Parameters<BetterAuthClientLike["getSession"]>[0]) => {
      assert.equal(input?.query?.disableCookieCache, true);
      assert.equal(input?.fetchOptions?.signal, controller.signal);
      return {
        data: {
          user: { id: "owner", name: "Owner", email: "owner@example.test", emailVerified: true },
        },
        error: null,
      };
    },
  } as unknown as BetterAuthClientLike);
  assert.equal(
    (await port.getSession({ fresh: true, signal: controller.signal }))?.emailVerified,
    true,
  );
});

test("a failed native sign-out keeps the account and other workspace recovery", async () => {
  const f = await fixture();
  try {
    f.storage.set("owner:other-workspace", "Private recovery");
    f.auth.signOut = async () => {
      throw new Error("Connection interrupted");
    };
    assert.equal(await f.model.signOut(), false);
    assert.equal(f.session.user.peek()?.id, "owner");
    assert.equal(f.model.signOutRequested.peek(), true);
    assert.equal(f.storage.get("owner:other-workspace"), "Private recovery");
    assert.equal(f.model.mail.messages.peek()[0]?.id, message.id);
    assert.ok(f.session.error.peek());
  } finally {
    f.dispose();
  }
});

test("an older native source read cannot replace a newly opened event editor", async () => {
  const source = deferred<Response>();
  let sourceStarted = false;
  const f = await fixture(() => {
    sourceStarted = true;
    return source.promise;
  });
  try {
    const editing = f.model.editEvent(event.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(sourceStarted, true);
    f.model.createEvent();
    source.resolve(json({ message }));
    assert.equal(await editing, false);
    assert.deepEqual(f.model.eventEditor.peek(), { existing: null, source: null });
  } finally {
    f.dispose();
  }
});

test("the native reader reads the open conversation for the loaded workspace only", async () => {
  const f = await fixture();
  try {
    f.model.mail.selectedId.value = message.id;
    while (f.model.conversations.status.peek() !== "ready")
      await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(
      f.model.conversations.messages.peek().map((row) => row.id),
      ["earlier", message.id],
    );
    // A new workspace is not ready until its own mailbox loads; the old thread clears.
    f.context.value = "owner:two";
    assert.deepEqual(f.model.conversations.messages.peek(), []);
    assert.equal(f.model.conversations.status.peek(), "idle");
  } finally {
    f.dispose();
  }
});
