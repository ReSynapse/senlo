import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import {
  ComposerModel,
  compositionForMessage,
  forwardComposition,
  type DraftRecoveryStore,
} from "../../src/core/models/composer.ts";
import { MailModel } from "../../src/core/models/mail.ts";
import { createApiClient } from "../../src/core/api/client.ts";
import type { Mail } from "../../src/core/contracts/mail.ts";
import { draftSnapshot, mailSchema } from "../../src/core/contracts/mail.ts";
import type { PendingSendIntent } from "../../src/core/models/send-intents.ts";

test("retiring a pending identity updates Send without replacing the inline editor", () => {
  const { model, intents } = setup();
  try {
    model.setContext("owner:workspace");
    model.start({
      draftId: "draft",
      mailboxId: "box",
      to: "recipient@example.test",
      subject: "Review",
      text: "Kept text",
    });
    assert.equal(model.canSend.peek(), true);
    intents.pendingRecords.value = [{ intentId: "request", mailId: "draft", revision: 1 }];
    assert.equal(model.canSend.peek(), false);
    intents.pendingRecords.value = [];
    assert.equal(model.canSend.peek(), true);
    assert.equal(model.body.peek(), "Kept text");
    assert.equal(model.opened.peek(), true);
  } finally {
    model[Symbol.dispose]();
  }
});

test("inline conversation navigation saves and resumes separate drafts, and never reopens a sent copy as a draft", async () => {
  const drafts = new Map<string, Mail>();
  let nextId = 0;
  const { model } = setup({
    saveDraft: async (input, id) => {
      const saved = { ...input, id: id || `draft-${++nextId}` } as Mail;
      drafts.set(saved.id, saved);
      return saved;
    },
  });
  const a = { mailboxId: "box", to: "nina@example.test", subject: "Coffee", replyToId: "source-a" };
  const b = { mailboxId: "box", to: "maya@example.test", subject: "Review", replyToId: "source-b" };
  try {
    model.setContext("owner:workspace");
    assert.equal(await model.navigate(a, "conversation-a"), true);
    model.body.value = "Nina draft";
    assert.equal(await model.navigate(b, "conversation-b"), true);
    assert.equal(drafts.get("draft-1")!.text, "Nina draft");
    model.body.value = "Maya draft";
    assert.equal(await model.navigate(a, "conversation-a"), true);
    assert.equal(model.body.peek(), "Nina draft");
    assert.equal(model.draftId.peek(), "draft-1");
    assert.equal(drafts.get("draft-2")!.text, "Maya draft");
    assert.equal(await model.save(true), true);
    assert.equal(await model.navigate(a, "conversation-a"), true);
    assert.equal(model.draftId.peek(), undefined);
    assert.equal(model.body.peek(), "");
    model.setContext("different:workspace");
    assert.equal(await model.navigate(b, "conversation-b"), true);
    assert.equal(model.body.peek(), "");
  } finally {
    model[Symbol.dispose]();
  }
});

test("Drafts and conversation aliases share the latest saved text and all retire on send", async () => {
  let saved: Mail;
  const { model } = setup({
    saveDraft: async (input) => (saved = { ...input, id: "draft" } as Mail),
  });
  const source = {
    mailboxId: "box",
    to: "nina@example.test",
    subject: "Coffee",
    replyToId: "source",
  };
  try {
    model.setContext("owner:workspace");
    await model.navigate(source, "conversation");
    model.body.value = "First saved text";
    await model.save();
    await model.navigate({ ...saved!, draftId: saved!.id }, "draft:alias");
    model.body.value = "Edited through Drafts";
    await model.save();
    await model.navigate(source, "conversation");
    assert.equal(model.body.peek(), "Edited through Drafts");
    assert.equal(model.draftId.peek(), "draft");
    assert.equal(await model.save(true), true);
    await model.navigate(source, "draft:alias");
    assert.equal(model.draftId.peek(), undefined);
    assert.equal(model.body.peek(), "");
  } finally {
    model[Symbol.dispose]();
  }
});

test("a clean inline saved draft adopts external text across aliases without saving it again", async () => {
  let saves = 0;
  const { model } = setup({
    saveDraft: async () => {
      saves++;
      return { id: "unexpected" } as Mail;
    },
  });
  const original = {
    mailboxId: "box",
    draftId: "draft",
    to: "nina@example.test",
    subject: "First subject",
    text: "First idea",
  };
  const updated = {
    ...original,
    to: "maya@example.test",
    cc: "review@example.test",
    subject: "Agent revised draft",
    text: "A revised idea to review",
  };
  const other = { mailboxId: "box", draftId: "other", text: "Other draft" };
  try {
    model.setContext("owner:workspace");
    await model.navigate(original, "conversation");
    await model.navigate(other, "other");
    await model.navigate(original, "draft:current");
    assert.equal(await model.navigate(updated, "draft:current"), true);
    assert.equal(model.body.peek(), updated.text);
    assert.equal(model.subject.peek(), updated.subject);
    assert.equal(model.to.peek(), updated.to);
    assert.equal(model.cc.peek(), updated.cc);
    assert.equal(model.dirty.peek(), false);
    assert.equal(model.opened.peek(), true);
    await model.navigate(other, "other");
    await model.navigate({ mailboxId: "box", replyToId: "source" }, "conversation");
    assert.equal(model.draftId.peek(), "draft");
    assert.equal(model.body.peek(), updated.text);
    assert.equal(saves, 0);
  } finally {
    model[Symbol.dispose]();
  }
});

test("external same-draft refresh preserves dirty human text, including restored tab recovery", async () => {
  let saves = 0;
  const original = {
    mailboxId: "box",
    draftId: "draft",
    to: "nina@example.test",
    text: "Original",
  };
  const updated = { ...original, text: "Agent update" };
  const first = setup({
    saveDraft: async () => {
      saves++;
      return { id: "unexpected" } as Mail;
    },
  });
  let restored: ComposerModel | undefined;
  let firstDisposed = false;
  try {
    first.model.setContext("owner:workspace");
    await first.model.navigate(original, "draft:current");
    first.model.body.value = "Human unfinished text";
    assert.equal(await first.model.navigate(updated, "draft:current"), true);
    assert.equal(first.model.body.peek(), "Human unfinished text");
    assert.equal(first.model.dirty.peek(), true);
    first.model.close();
    first.model[Symbol.dispose]();
    firstDisposed = true;
    restored = setup(
      {
        saveDraft: async () => {
          saves++;
          return { id: "unexpected" } as Mail;
        },
      },
      first.recovery,
    ).model;
    restored.setContext("owner:workspace");
    restored.bindNavigation("draft:current");
    assert.equal(await restored.navigate(updated, "draft:current"), true);
    assert.equal(restored.body.peek(), "Human unfinished text");
    assert.equal(restored.dirty.peek(), true);
    assert.equal(restored.draftId.peek(), "draft");
    assert.equal(saves, 0);
  } finally {
    restored?.[Symbol.dispose]();
    if (!firstDisposed) first.model[Symbol.dispose]();
  }
});

test("inline navigation retains changed or unsaved text and never parks an uncertain send", async () => {
  let release!: (mail: Mail) => void;
  const { model } = setup({
    saveDraft: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
    send: async () => false,
  });
  const a = { mailboxId: "box", to: "nina@example.test", subject: "Coffee", text: "Original" };
  try {
    model.setContext("owner:workspace");
    await model.navigate(a, "a");
    model.body.value = "Save this";
    const switching = model.navigate({ ...a, to: "maya@example.test" }, "b");
    model.body.value = "A newer edit while saving";
    assert.equal(await model.navigate({ ...a, text: "External saved text" }, "a"), false);
    assert.equal(model.body.peek(), "A newer edit while saving");
    release({ id: "saved" } as Mail);
    assert.equal(await switching, false);
    assert.equal(model.body.peek(), "A newer edit while saving");
    assert.equal(model.navigationKey.peek(), "a");
    const sending = model.save(true);
    release({ id: "saved" } as Mail);
    assert.equal(await sending, false);
    assert.equal(model.deliveryBlocked.peek(), true);
    assert.equal(await model.navigate({ ...a, text: "External saved text" }, "a"), false);
    assert.equal(await model.navigate({ ...a, to: "maya@example.test" }, "b"), false);
    assert.equal(model.body.peek(), "A newer edit while saving");
    assert.equal(model.navigationKey.peek(), "a");
  } finally {
    model[Symbol.dispose]();
  }
});

test("saving for file attachment keeps the partial composer open and reuses the saved draft", async () => {
  const { model } = setup();
  try {
    model.setContext("user:personal");
    assert.equal(model.start({ mailboxId: "box", subject: "A file" }), true);
    assert.equal(await model.save(false, true), true);
    assert.equal(model.opened.peek(), true);
    assert.equal(model.active.peek(), true);
    assert.equal(model.draftId.peek(), "saved");
    assert.equal(model.subject.peek(), "A file");
    assert.equal(model.saving.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a signature goes under a message started here, follows the sender while untouched and never touches saved or edited text", async () => {
  const records = new Map<string, string>();
  const storage: DraftRecoveryStore = {
    read: (key) => records.get(key) ?? null,
    write: (key, value) => void records.set(key, value),
    remove: (key) => void records.delete(key),
    clear: () => records.clear(),
  };
  const { model } = setup({}, storage);
  const fresh = { mailboxId: "box", to: "nina@example.test", subject: "Hello" };
  try {
    model.setContext("owner:workspace");
    assert.equal(model.applySignature("Alex"), false, "nothing is being written");
    model.start(fresh);
    assert.equal(model.applySignature("  Alex\nReSynapse  "), true);
    assert.equal(model.body.peek(), "\n\n-- \nAlex\nReSynapse");
    // An untouched signature is not a message and not an unsaved change.
    assert.equal(model.blank.peek(), true);
    assert.equal(model.dirty.peek(), false);
    assert.equal(model.canSend.peek(), false);
    assert.equal(model.sendHint.peek(), "Write a message to send.");
    assert.equal(records.size, 0);
    assert.equal(model.applySignature("Alex\nReSynapse"), false, "applying it again adds nothing");

    // Text typed above it keeps the signature swappable when the sender changes.
    model.body.value = `Thanks!${model.body.peek()}`;
    assert.equal(model.canSend.peek(), true);
    assert.equal(model.dirty.peek(), true);
    assert.equal(model.applySignature("Team inbox"), true);
    assert.equal(model.body.peek(), "Thanks!\n\n-- \nTeam inbox");
    // A sender without a signature removes it; one with a signature adds it back.
    assert.equal(model.applySignature(""), true);
    assert.equal(model.body.peek(), "Thanks!");
    assert.equal(model.applySignature("Alex"), true);
    assert.equal(model.body.peek(), "Thanks!\n\n-- \nAlex");

    // An edited signature belongs to the person: it is never swapped or repeated.
    model.body.value = "Thanks!\n\n-- \nAlex (on holiday)";
    assert.equal(model.applySignature("Team inbox"), false);
    assert.equal(model.applySignature("Alex"), false);
    assert.equal(model.body.peek(), "Thanks!\n\n-- \nAlex (on holiday)");

    // Recovered text (a reload) and a saved draft are left exactly as they were.
    model.setContext(null);
    model.setContext("owner:workspace");
    assert.equal(model.body.peek(), "Thanks!\n\n-- \nAlex (on holiday)");
    assert.equal(model.applySignature("Alex"), false);
    assert.equal(model.discard(), true);
    model.start({ ...fresh, draftId: "draft", text: "Saved text" });
    assert.equal(model.applySignature("Alex"), false);
    assert.equal(model.body.peek(), "Saved text");
    assert.equal(model.discard(), true);
    model.start({ ...fresh, text: "Prepared elsewhere" });
    assert.equal(model.applySignature("Alex"), false);
    assert.equal(model.body.peek(), "Prepared elsewhere");
    assert.equal(model.discard(), true);

    // A reply started empty takes the signature when it is first applied, and
    // moving to another conversation starts clean again.
    assert.equal(await model.navigate({ ...fresh, replyToId: "source-a" }, "conversation-a"), true);
    assert.equal(model.body.peek(), "");
    assert.equal(model.applySignature("Alex"), true);
    assert.equal(model.dirty.peek(), false);
    assert.equal(await model.navigate({ ...fresh, replyToId: "source-b" }, "conversation-b"), true);
    assert.equal(model.body.peek(), "");
    assert.equal(model.applySignature("Alex"), true);
    assert.equal(model.body.peek(), "\n\n-- \nAlex");
  } finally {
    model[Symbol.dispose]();
  }
});

test("the logo follows an untouched sender signature and can be removed independently", () => {
  const { model } = setup();
  try {
    const signature = "Alex\nReSynapse";
    const logo = "https://resynapse.example.test/logo.webp";
    model.setContext("owner:workspace");
    model.start({ mailboxId: "box" });
    assert.equal(model.applySignature(signature, logo), true);
    assert.equal(model.signatureLogo.peek(), logo);
    assert.equal(model.dirty.peek(), false);
    const footer = model.body.peek();
    model.body.value = `Thanks!${footer}`;
    model.fromId.value = "another-box";
    const otherLogo = "https://team.example.test/logo.png";
    assert.equal(model.applySignature(signature, otherLogo), true);
    assert.equal(model.signatureLogo.peek(), otherLogo);
    model.removeSignatureLogo();
    assert.equal(model.applySignature(signature, otherLogo), false);
    assert.equal(model.signatureLogo.peek(), undefined);
    assert.equal(model.body.peek(), `Thanks!${footer}`);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a sender change during a save or a review still swaps the signature once it settles", async () => {
  let release!: (saved: Mail) => void;
  const { model } = setup({
    saveDraft: (input) =>
      new Promise<Mail>((resolve) => {
        release = (saved) => resolve({ ...input, ...saved } as Mail);
      }),
  });
  try {
    model.setContext("owner:workspace");
    model.start({ mailboxId: "box", to: "nina@example.test", subject: "Hello" });
    assert.equal(model.applySignature("First address"), true);
    model.body.value = `Hi${model.body.peek()}`;
    const saving = model.save(false, true);
    assert.equal(model.saving.peek(), true);
    // The From address changes while the save is in flight.
    model.fromId.value = "other";
    assert.equal(model.applySignature("Second address"), false);
    assert.equal(model.body.peek(), "Hi\n\n-- \nFirst address");
    release({ id: "draft" } as Mail);
    await saving;
    assert.equal(model.saving.peek(), false);
    assert.equal(model.body.peek(), "Hi\n\n-- \nSecond address");
    // The swap after the save is a new unsaved change, not silently part of it.
    assert.equal(model.dirty.peek(), true);
    // A newer composition never receives a request left over from the old one.
    assert.equal(model.discard(), true);
    model.start({ mailboxId: "box", to: "maya@example.test", subject: "Other" });
    assert.equal(model.body.peek(), "");
  } finally {
    model[Symbol.dispose]();
  }
});

function setup(
  overrides: Omit<Partial<MailModel>, "send"> & { send?: (saved: Mail) => Promise<boolean> } = {},
  storage?: DraftRecoveryStore,
) {
  const records = new Map<string, string>();
  const recovery = storage ?? {
    read: (key: string) => records.get(key) ?? null,
    write: (key: string, value: string) => {
      records.set(key, value);
    },
    remove: (key: string) => {
      records.delete(key);
    },
    clear: () => records.clear(),
  };
  const { send, ...mailOverrides } = overrides;
  const mail = {
    saveDraft: async () => ({ id: "saved" }) as Mail,
    readDraft: async () => null,
    draftConflict: signal(false),
    creationReplayed: signal(false),
    checkDraftCreation: async () => ({ found: false as const }),
    cancelDraftCreation: async () => null,
    error: signal<string | null>(null),
    status: signal<"ready" | "loading" | "error" | "idle">("ready"),
    busy: signal(false),
    ...mailOverrides,
  } as MailModel;
  const save = mail.saveDraft;
  mail.saveDraft = async (...args) => {
    const result = await save(...args);
    return result
      ? {
          ...version(args[0].text),
          ...args[0],
          ...result,
        }
      : null;
  };
  const intents = {
    send: send ?? (async () => true),
    setContext: () => {},
    error: mail.error,
    ready: signal(true),
    pendingRecords: signal<PendingSendIntent[]>([]),
  };
  let sequence = 0;
  return {
    records,
    recovery,
    model: new ComposerModel(
      mail,
      recovery,
      intents,
      () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
    ),
    mail,
    intents,
  };
}

test("closing and reloading recovers partial composition only for the same user/workspace", () => {
  const { model, recovery } = setup();
  model.setContext("user:personal");
  model.start({ mailboxId: "my-box" });
  model.to.value = "unfinished address";
  model.cc.value = "one@example.test, unfinished";
  model.bcc.value = "private@";
  model.body.value = "An idea I do not want to lose";
  model.close();
  assert.equal(model.dirty.peek(), true);
  model[Symbol.dispose]();
  const restored = setup({}, recovery).model;
  try {
    restored.setContext("other-user:personal");
    assert.equal(restored.active.peek(), false);
    restored.setContext("user:team");
    assert.equal(restored.active.peek(), false);
    restored.setContext("user:personal");
    assert.equal(restored.body.peek(), "An idea I do not want to lose");
    assert.equal(restored.to.peek(), "unfinished address");
    assert.equal(restored.cc.peek(), "one@example.test, unfinished");
    assert.equal(restored.bcc.peek(), "private@");
    assert.equal(restored.opened.peek(), false);
    restored.resume();
    assert.equal(restored.opened.peek(), true);
  } finally {
    restored[Symbol.dispose]();
  }
});

test("a recovered draft waits for a pending reader operation and saves exactly once when ready", async () => {
  const source: Mail = {
    id: "source",
    mailboxId: "box",
    from: "sender@example.test",
    to: "owner@example.test",
    senderName: "Sender",
    subject: "Source",
    text: "Original",
    folder: "inbox",
    originFolder: "inbox",
    unread: false,
    starred: false,
    categoryId: null,
    confidence: null,
    classificationModel: null,
    receivedAt: "2026-10-16T09:00:00Z",
    replyToId: null,
    isDemo: false,
    deliveryState: "idle",
    sendRevision: 0,
    spamVerdict: "unknown",
    spamSource: "none",
    spamRevision: 0,
    spamClassifiedAt: null,
  };
  let release!: (response: Response) => void;
  const held = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let writes = 0;
  const json = (value: unknown) => new Response(JSON.stringify(value));
  const mail = new MailModel(
    createApiClient({
      baseUrl: "",
      fetch: async (url, init) => {
        const path = String(url).split("?")[0];
        if (path === "/api/mailboxes")
          return json({
            mailboxes: [{ id: "box", address: "owner@example.test", name: "Owner" }],
            classificationAvailable: false,
            deliveryMode: "local",
          });
        if (path === "/api/mail") return json({ messages: [source], nextCursor: null });
        if (path === "/api/categories") return json({ categories: [] });
        if (path === "/api/events") return json({ events: [], nextCursor: null });
        if (path === "/api/mail/source") return held;
        if (path?.startsWith("/api/mail/draft-creations/")) {
          writes++;
          const input = JSON.parse(String(init?.body));
          return json({
            replayed: false,
            message: { ...source, ...input, id: "saved", folder: "drafts", originFolder: "drafts" },
          });
        }
        throw new Error(`Unexpected fixture request ${path}`);
      },
    }),
  );
  const { recovery, model: unused } = setup();
  unused[Symbol.dispose]();
  const model = new ComposerModel(
    mail,
    recovery,
    undefined,
    () => "00000000-0000-4000-8000-000000000001",
  );
  try {
    recovery.write(
      "user:workspace",
      JSON.stringify({
        mailboxId: "box",
        to: "recipient@example.test",
        cc: "unfinished@",
        bcc: "private unfinished@",
        subject: "Reply",
        text: "Recovered text",
        replyToId: "source",
      }),
    );
    model.setContext("user:workspace");
    model.resume();
    assert.equal(model.canSave.peek(), false);
    assert.equal(await model.save(), false);
    assert.match(model.error.peek()!, /finish loading or working/);
    await mail.load();
    const opening = mail.openById("source");
    assert.equal(mail.busy.peek(), true);
    assert.equal(model.canSave.peek(), false);
    assert.equal(await model.save(), false);
    assert.equal(writes, 0);
    assert.equal(model.bcc.peek(), "private unfinished@");
    assert.equal(model.opened.peek(), true);
    assert.match(model.error.peek()!, /draft text is kept/);
    release(json({ message: source }));
    assert.equal(await opening, true);
    assert.equal(model.canSave.peek(), true);
    assert.equal(await model.save(), true);
    assert.equal(writes, 1);
    assert.equal(model.draftId.peek(), "saved");
    assert.equal(model.opened.peek(), false);
  } finally {
    release(json({ message: source }));
    model[Symbol.dispose]();
    mail[Symbol.dispose]();
  }
});

test("a mailbox adapter returning no save receipt always leaves a visible error", async () => {
  const { model } = setup({ saveDraft: async () => null });
  try {
    model.setContext("user:workspace");
    model.start({ mailboxId: "box", cc: "unfinished@", text: "Keep this" });
    assert.equal(await model.save(), false);
    assert.match(model.error.peek()!, /draft was not saved/);
    assert.equal(model.body.peek(), "Keep this");
    assert.equal(model.opened.peek(), true);
  } finally {
    model[Symbol.dispose]();
  }
});

test("unfinished CC/BCC saves exactly and blocks send until the lists are complete", async () => {
  const writes: unknown[] = [];
  const { model } = setup({
    saveDraft: async (input) => {
      writes.push(input);
      return { id: "saved" } as Mail;
    },
  });
  try {
    model.setContext("user:personal");
    model.start({
      mailboxId: "box",
      to: "first@example.test, second@example.test",
      cc: "unfinished@",
      bcc: "secret@",
      subject: "Recipients",
      text: "A private draft",
    });
    assert.equal(model.canSend.peek(), false);
    assert.equal(model.savedText.peek(), "A private draft");
    assert.match(model.recipientError.peek()!, /unfinished draft/);
    assert.equal(await model.save(true), false);
    assert.equal(writes.length, 0);
    assert.equal(await model.save(false, true), true);
    assert.deepEqual(writes, [
      {
        mailboxId: "box",
        to: "first@example.test, second@example.test",
        cc: "unfinished@",
        bcc: "secret@",
        subject: "Recipients",
        text: "A private draft",
        replyToId: null,
      },
    ]);
    model.cc.value = "copy@example.test";
    model.bcc.value = "secret@example.test";
    assert.equal(model.recipientError.peek(), null);
    model.to.value = " ";
    model.cc.value = "";
    model.bcc.value = "";
    assert.equal(model.recipientError.peek(), null, "an empty envelope is not an error");
    model.body.value = "Unsaved words";
    assert.equal(model.savedText.peek(), "A private draft", "typing keeps the saved text");
    model.body.value = "A private draft";
    assert.equal(model.canSend.peek(), false);
    model.to.value = "first@example.test, second@example.test";
    model.cc.value = "copy@example.test";
    model.bcc.value = "secret@example.test";
    assert.equal(model.canSend.peek(), true);
    assert.equal(model.dirty.peek(), true);
    model.setContext("different:workspace");
    assert.equal(model.cc.peek(), "");
    assert.equal(model.bcc.peek(), "");
  } finally {
    model[Symbol.dispose]();
  }
});

test("shared reply preparation honors Reply-To, excludes owned aliases and never copies BCC", () => {
  const source = {
    id: "source",
    mailboxId: "mine",
    from: "sender@example.test",
    to: "alias@example.test",
    headerTo: ["alias@example.test", "catchall@example.test", "other@example.test"],
    envelopeTo: "catchall@example.test",
    cc: "copy@example.test, OWNER@example.test",
    bcc: "hidden@example.test",
    replyTo: ["reply@example.test"],
    subject: "Plans",
    text: "Original",
    folder: "inbox",
    originFolder: "inbox",
    replyToId: null,
  } as Mail;
  const boxes = [
    { id: "mine", address: "owner@example.test" },
    { id: "alias", address: "alias@example.test" },
  ];
  const single = compositionForMessage(source, boxes, "reply"),
    all = compositionForMessage(source, boxes, "all");
  assert.equal(single.to, "reply@example.test");
  assert.equal(single.cc, "");
  assert.equal(single.bcc, "");
  assert.equal(all.to, "reply@example.test, other@example.test");
  assert.equal(all.cc, "copy@example.test");
  assert.equal(all.bcc, "");
  assert.equal(all.replyToId, "source");
  assert.equal(all.subject, "Re: Plans");
  assert.equal(all.text, "");
  const sent = compositionForMessage(
    {
      ...source,
      from: "owner@example.test",
      folder: "sent",
      originFolder: "sent",
      to: "recipient@example.test",
      headerTo: ["recipient@example.test"],
    },
    boxes,
    "reply",
  );
  assert.equal(sent.to, "recipient@example.test");
  assert.equal(sent.bcc, "");
});

test("a recipient edit while saving a send cannot silently send the older recipients", async () => {
  let finish!: (value: Mail) => void;
  let sends = 0;
  const { model } = setup({
    saveDraft: async () =>
      new Promise<Mail>((resolve) => {
        finish = resolve;
      }),
    send: async () => {
      sends++;
      return true;
    },
  });
  try {
    model.setContext("user:personal");
    model.start({
      mailboxId: "box",
      to: "first@example.test",
      cc: "copy@example.test",
      bcc: "hidden@example.test",
      subject: "Review",
      text: "Review these recipients",
    });
    const pending = model.save(true);
    model.bcc.value = "replacement@example.test";
    finish({ id: "saved" } as Mail);
    assert.equal(await pending, false);
    assert.equal(sends, 0);
    assert.equal(model.bcc.peek(), "replacement@example.test");
    assert.equal(model.dirty.peek(), true);
    assert.equal(model.opened.peek(), true);
    assert.match(model.error.peek()!, /changed while saving/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("replacement requires explicit discard and logout clears browser recovery", () => {
  const { model, records } = setup();
  try {
    model.setContext("user:personal");
    model.start({ mailboxId: "box" });
    model.body.value = "Keep this";
    assert.equal(model.start({ mailboxId: "box", text: "Replace" }), false);
    assert.equal(model.body.peek(), "Keep this");
    assert.equal(model.discard(), true);
    assert.equal(records.size, 0);
    model.start({ mailboxId: "box" });
    model.body.value = "Private";
    model.logout();
    assert.equal(records.size, 0);
    assert.equal(model.active.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("saving incomplete drafts succeeds, sending them does not, and a saved draft reuses its ID", async () => {
  const calls: (string | undefined)[] = [];
  const { model, records } = setup({
    saveDraft: async (_body, id) => {
      calls.push(id);
      return { id: id || "new-id" } as Mail;
    },
  });
  try {
    model.setContext("user:personal");
    model.start({ mailboxId: "box" });
    model.body.value = "Still thinking";
    assert.equal(await model.save(true), false);
    assert.equal(calls.length, 0);
    assert.equal(await model.save(), true);
    assert.equal(records.size, 0);
    model.start({ mailboxId: "box", text: "Still thinking", draftId: "new-id" });
    model.body.value = "Second version";
    assert.equal(await model.save(), true);
    assert.deepEqual(calls, [undefined, "new-id"]);
  } finally {
    model[Symbol.dispose]();
  }
});

test("leaving the editor saves changed text to Drafts and keeps a failed save open", async () => {
  const calls: (string | undefined)[] = [];
  let refuse = false;
  const { model, records } = setup({
    saveDraft: async (_body, id) => {
      calls.push(id);
      return refuse ? null : ({ id: id || "kept-id" } as Mail);
    },
  });
  try {
    model.setContext("user:personal");
    model.start({ mailboxId: "box" });
    assert.equal(await model.leave(), true);
    assert.equal(calls.length, 0, "an untouched message is not saved");
    assert.equal(model.opened.peek(), false);
    model.start({ mailboxId: "box" });
    model.to.value = "nina@example.test";
    assert.equal(await model.leave(), true);
    assert.deepEqual(calls, [undefined], "a recipient-only change is still saved");
    assert.equal(model.opened.peek(), false);
    assert.equal(model.dirty.peek(), false);
    assert.equal(records.size, 0);
    model.start({ mailboxId: "box", draftId: "kept-id", to: "nina@example.test" });
    model.body.value = "Not yet";
    refuse = true;
    assert.equal(await model.leave(), false);
    assert.equal(model.opened.peek(), true);
    assert.equal(model.body.peek(), "Not yet");
    assert.match(model.error.peek()!, /draft was not saved/);
  } finally {
    model[Symbol.dispose]();
  }
});

test("switching an untouched reply between Reply and Reply all is not an edit", async () => {
  const calls: (string | undefined)[] = [];
  const { model } = setup({
    saveDraft: async (_body, id) => {
      calls.push(id);
      return { id: id || "reply-id" } as Mail;
    },
  });
  try {
    model.setContext("user:personal");
    model.start({ mailboxId: "box", to: "a@example.test, b@example.test", replyToId: "m1" });
    model.retarget({ to: "a@example.test", cc: "", replyId: "m1" });
    assert.equal(model.dirty.peek(), false);
    assert.equal(await model.leave(), true);
    assert.equal(calls.length, 0, "an untouched reply is not saved");
    model.start({ mailboxId: "box", to: "a@example.test", replyToId: "m1" });
    model.body.value = "Thanks";
    model.retarget({ to: "a@example.test, b@example.test", cc: "", replyId: "m1" });
    assert.equal(model.dirty.peek(), true);
    assert.equal(model.to.peek(), "a@example.test, b@example.test");
    assert.equal(await model.leave(), true);
    assert.equal(calls.length, 1, "a written reply is saved with its new recipients");
  } finally {
    model[Symbol.dispose]();
  }
});

test("late save response cannot overwrite a different workspace's recovered text", async () => {
  let resolve!: (value: Mail) => void;
  const saved = new Promise<Mail>((r) => {
    resolve = r;
  });
  const { model, records } = setup({ saveDraft: async () => saved });
  try {
    model.setContext("user:one");
    model.start({ mailboxId: "one" });
    model.body.value = "First workspace";
    const pending = model.save();
    model.setContext("user:two");
    model.start({ mailboxId: "two" });
    model.body.value = "Second workspace";
    resolve({ id: "first-draft" } as Mail);
    assert.equal(await pending, false);
    assert.equal(model.body.peek(), "Second workspace");
    assert.equal(model.draftId.peek(), undefined);
    assert.equal(records.size, 2);
  } finally {
    model[Symbol.dispose]();
  }
});

test("failed delivery preserves the server draft and prevents a blind repeated send", async () => {
  let sends = 0;
  const { model } = setup({
    send: async () => {
      sends++;
      return false;
    },
  });
  try {
    model.setContext("user:personal");
    model.start({ mailboxId: "box", to: "recipient@example.test", subject: "Hello", text: "Hi" });
    assert.equal(await model.save(true), false);
    assert.equal(model.draftId.peek(), "saved");
    assert.equal(model.deliveryBlocked.peek(), true);
    assert.equal(await model.save(true), false);
    assert.equal(sends, 1);
  } finally {
    model[Symbol.dispose]();
  }
});

test("unavailable browser storage keeps editing available and reports recovery failure", () => {
  const { model } = setup(
    {},
    {
      read: () => null,
      remove: () => {},
      clear: () => {},
      write: () => {
        throw new Error("Quota exceeded");
      },
    },
  );
  try {
    model.setContext("user:personal");
    model.start({ mailboxId: "box" });
    model.body.value = "Keep in memory";
    assert.equal(model.body.peek(), "Keep in memory");
    assert.match(model.recoveryError.peek() || "", /recovery is unavailable/);
  } finally {
    model[Symbol.dispose]();
  }
});

function version(text: string): Mail {
  return mailSchema.parse({
    id: "shared-draft",
    mailboxId: "box",
    from: "owner@example.test",
    to: "recipient@example.test",
    cc: "copy@example.test",
    bcc: "hidden@example.test",
    subject: "Shared draft",
    text,
    senderName: "Owner",
    folder: "drafts",
    originFolder: "drafts",
    unread: false,
    starred: false,
    categoryId: null,
    confidence: null,
    classificationModel: null,
    receivedAt: "2026-10-29T10:00:00.000Z",
    replyToId: null,
    isDemo: false,
    deliveryState: "idle",
  });
}

test("a stale Send preserves local edits and requires reviewed resolution before any dispatch", async () => {
  const original = version("Originally reviewed"),
    latest = version("Saved in another tab");
  const conflicted = signal(true);
  let writes = 0,
    reads = 0,
    sends = 0;
  const { model, records } = setup({
    draftConflict: conflicted,
    saveDraft: async (body, id, expected) => {
      writes++;
      assert.equal(id, original.id);
      if (writes === 1) {
        assert.deepEqual(expected, draftSnapshot(original));
        return null;
      }
      assert.deepEqual(expected, draftSnapshot(latest));
      return { ...latest, ...body };
    },
    readDraft: async () => {
      reads++;
      return latest;
    },
    send: async () => {
      sends++;
      return true;
    },
  });
  try {
    model.setContext("owner:workspace");
    model.start(compositionForMessage(original, []));
    model.body.value = "My unsaved changes";
    assert.equal(await model.save(true), false);
    assert.equal(model.body.peek(), "My unsaved changes");
    assert.equal(model.dirty.peek(), true);
    assert.equal(model.canSave.peek(), false);
    assert.equal(model.deliveryBlocked.peek(), false);
    assert.equal(sends, 0);
    assert.equal(await model.navigate({ mailboxId: "box" }, "elsewhere"), false);
    assert.equal(writes, 1);
    assert.equal(await model.reviewLatest(), true);
    assert.equal(reads, 1);
    assert.equal(writes, 1);
    assert.equal(model.reviewedDraft.peek()?.text, latest.text);
    assert.equal(model.body.peek(), "My unsaved changes");
    assert.equal(model.resolveReview(false), true);
    assert.equal(model.dirty.peek(), true);
    assert.equal(model.savedText.peek(), latest.text);
    assert.equal(model.canSave.peek(), true);
    assert.equal(sends, 0);
    assert.equal(await model.save(), true);
    assert.equal(writes, 2);
    assert.equal(sends, 0);
    assert.equal(records.size, 0);
  } finally {
    model[Symbol.dispose]();
  }
});

test("using a reviewed saved version replaces local text only by explicit choice without a write", async () => {
  const original = version("Old"),
    latest = { ...version("Newest"), bcc: "new-hidden@example.test" };
  const { model, records } = setup({
    draftConflict: signal(true),
    saveDraft: async () => null,
    readDraft: async () => latest,
  });
  try {
    model.setContext("owner:workspace");
    model.start(compositionForMessage(original, []));
    model.body.value = "Local changes";
    await model.save();
    await model.reviewLatest();
    assert.equal(model.body.peek(), "Local changes");
    assert.equal(model.resolveReview(true), true);
    assert.equal(model.body.peek(), "Newest");
    assert.equal(model.bcc.peek(), latest.bcc);
    assert.equal(model.dirty.peek(), false);
    assert.equal(model.opened.peek(), true);
    assert.equal(records.size, 0);
  } finally {
    model[Symbol.dispose]();
  }
});

test("dirty recovery retains its original server snapshot instead of assuming newer content was reviewed", async () => {
  const original = version("Server baseline");
  const first = setup();
  first.model.setContext("owner:workspace");
  first.model.start(compositionForMessage(original, []));
  first.model.body.value = "Recovered local text";
  first.model[Symbol.dispose]();
  let saves = 0;
  const next = setup(
    {
      saveDraft: async (body, id, expected) => {
        saves++;
        assert.equal(body.text, "Recovered local text");
        assert.equal(id, original.id);
        assert.deepEqual(expected, draftSnapshot(original));
        return null;
      },
    },
    first.recovery,
  );
  try {
    next.model.setContext("owner:workspace");
    next.model.resume();
    assert.equal(next.model.body.peek(), "Recovered local text");
    assert.equal(await next.model.save(), false);
    assert.equal(saves, 1);
  } finally {
    next.model[Symbol.dispose]();
  }
});

test("late draft reviews and locked saved messages cannot replace current edits", async () => {
  let finish!: (mail: Mail) => void;
  const { model } = setup({
    readDraft: () =>
      new Promise((done) => {
        finish = done;
      }),
  });
  try {
    model.setContext("owner:one");
    model.start(compositionForMessage(version("Old"), []));
    model.body.value = "Keep privately";
    const pending = model.reviewLatest();
    model.setContext("owner:two");
    model.start({ mailboxId: "two", text: "Other workspace" });
    finish(version("Private old workspace"));
    assert.equal(await pending, false);
    assert.equal(model.reviewedDraft.peek(), null);
    assert.equal(model.resolveReview(true), false);
    assert.equal(model.body.peek(), "Other workspace");
  } finally {
    model[Symbol.dispose]();
  }
  for (const changed of [{ folder: "sent" as const }, { deliveryState: "uncertain" }]) {
    const t = setup({ readDraft: async () => ({ ...version("Locked"), ...changed }) });
    try {
      t.model.setContext("owner:workspace");
      t.model.start(compositionForMessage(version("Old"), []));
      t.model.body.value = "Keep this text";
      assert.equal(await t.model.reviewLatest(), false);
      assert.equal(t.model.resolveReview(false), false);
      assert.equal(t.model.body.peek(), "Keep this text");
      assert.match(t.model.error.peek()!, /no longer an editable draft/);
    } finally {
      t.model[Symbol.dispose]();
    }
  }
});

test("a held send schedules the saved draft instead of sending it now", async () => {
  const held: { id: string; body: { intentId: string; revision: number; sendAt: number } }[] = [];
  let sends = 0;
  const { model } = setup({
    send: async () => {
      sends++;
      return true;
    },
    schedule: async (id, body) => {
      held.push({ id, body });
      return { id, deliveryState: "scheduled", scheduledSendAt: body.sendAt } as Mail;
    },
  });
  try {
    model.setContext("user:personal");
    model.start({ mailboxId: "box", to: "recipient@example.test", subject: "Hello", text: "Hi" });
    const at = Date.now() + 10_000;
    assert.equal(await model.save({ at }), true);
    assert.equal(sends, 0);
    assert.equal(held.length, 1);
    assert.equal(held[0]!.id, "saved");
    assert.equal(held[0]!.body.sendAt, at);
    assert.match(held[0]!.body.intentId, /^00000000-0000-4000-8000-/);
    assert.equal(model.opened.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("a refused hold keeps the draft editable with the reason", async () => {
  const { model, mail } = setup({
    schedule: async () => {
      (mail.error as { value: string | null }).value = "Pick a send time within a year.";
      return null;
    },
  });
  try {
    model.setContext("user:personal");
    model.start({ mailboxId: "box", to: "recipient@example.test", subject: "Hello", text: "Hi" });
    assert.equal(await model.save({ at: Date.now() + 1000 }), false);
    assert.equal(model.deliveryBlocked.peek(), false);
    assert.equal(model.error.peek(), "Pick a send time within a year.");
  } finally {
    model[Symbol.dispose]();
  }
});

test("forwarding starts a new message with the original below a forwarded header", () => {
  const input = forwardComposition(
    {
      mailboxId: "box-1",
      from: "nina@example.test",
      senderName: "Nina Patel",
      to: "me@example.test",
      cc: "",
      subject: "Fwd: A little space",
      text: "Hey,\nCoffee?",
      receivedAt: "2026-11-19T16:35:00.000Z",
    },
    [{ id: "box-1", address: "me@example.test" }],
  );
  assert.equal(input.to, "");
  assert.equal(input.mailboxId, "box-1");
  assert.equal(input.subject, "Fwd: A little space");
  assert.equal(input.replyToId, null);
  assert.ok(!("draftId" in input));
  assert.match(
    input.text!,
    /^\n\n---------- Forwarded message ---------\nFrom: Nina Patel <nina@example.test>\n/,
  );
  // Mail that went only to you drops the To line; the date reads in local time.
  assert.match(input.text!, /\nSubject: Fwd: A little space\n\nHey,\nCoffee\?$/);
  assert.match(input.text!, /\nDate: \w{3}, Nov 19, 2026, \d{1,2}:35 [AP]M\n/);
});
