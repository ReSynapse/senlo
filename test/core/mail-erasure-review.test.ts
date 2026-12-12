import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import { MailModel } from "../../src/core/models/mail.ts";
import { MailErasureReviewModel } from "../../src/core/models/mail-erasure-review.ts";

const json = (body: unknown) => Response.json(body);
function reading(path: string) {
  if (path === "/api/mailboxes")
    return json({
      mailboxes: [],
      classificationAvailable: false,
      deliveryMode: "local",
      inboxUnread: 0,
    });
  if (path === "/api/categories") return json({ categories: [] });
  if (path === "/api/storage") return json({ usedBytes: 0, quotaBytes: 2 * 1024 ** 3 });
  return json({ messages: [], nextCursor: null });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("erasure reviews clear private subjects across interrupted authority, workspace and disposal; old callbacks cannot revive", async () => {
  let writes = 0;
  const mail = new MailModel(
    createApiClient({
      baseUrl: "https://local.test",
      fetch: async () => {
        writes++;
        throw new Error("No request expected");
      },
    }),
  );
  mail.status.value = "ready";
  const context = signal<string | null>("user:workspace:owner"),
    workspace = signal<string | null>("workspace");
  const model = new MailErasureReviewModel(mail, context, workspace);
  try {
    model.trash();
    const replaced = model.review.peek()!;
    model.message({ id: "private", subject: "Private old subject" });
    assert.equal(await model.confirm(replaced), false);
    assert.equal(model.messageReview.peek()?.subject, "Private old subject");
    const old = model.review.peek()!;
    assert.equal(old.kind, "message");
    context.value = null;
    assert.equal(model.review.peek(), null);
    context.value = old.context;
    assert.equal(
      await model.confirm(old),
      false,
      "Restoring the same context text cannot restore an old review",
    );
    model.trash();
    const beforeSwitch = model.review.peek()!;
    workspace.value = "second";
    assert.equal(model.review.peek(), null);
    assert.equal(await model.confirm(beforeSwitch), false);
    context.value = "user:second:member";
    model.trash();
    model.close();
    assert.equal(model.review.peek(), null);
    mail.busy.value = true;
    model.message({ id: "blocked", subject: "Blocked" });
    assert.equal(model.review.peek(), null);
    mail.busy.value = false;
    context.value = null;
    model.trash();
    assert.equal(model.review.peek(), null);
    context.value = "user:second:member";
    model.message({ id: "new", subject: "Current private subject" });
    const last = model.review.peek()!;
    model[Symbol.dispose]();
    assert.equal(model.review.peek(), null);
    assert.equal(await model.confirm(last), false);
    assert.equal(writes, 0);
  } finally {
    model[Symbol.dispose]();
    mail[Symbol.dispose]();
  }
});

for (const kind of ["message", "trash", "spam"] as const) {
  test(`${kind} confirmation cannot dispatch with credentials resolved after authority was interrupted`, async () => {
    const headers = deferred<Record<string, string>>(),
      entered = deferred<void>();
    let writes = 0;
    const mail = new MailModel(
      createApiClient({
        baseUrl: "https://local.test",
        headers: () => {
          entered.resolve();
          return headers.promise;
        },
        fetch: async () => {
          writes++;
          throw new Error("No request expected");
        },
      }),
    );
    mail.status.value = "ready";
    const context = signal<string | null>("scope"),
      workspace = signal<string | null>("workspace");
    const model = new MailErasureReviewModel(mail, context, workspace);
    try {
      if (kind === "trash") model.trash();
      else if (kind === "spam") model.spam();
      else model.message({ id: "mail", subject: "Private" });
      const target = model.review.peek()!;
      const pending = model.confirm(target);
      await entered.promise;
      model.close();
      assert.equal(
        model.review.peek(),
        target,
        "A live operation keeps its review until authority changes",
      );
      context.value = null;
      context.value = "scope";
      headers.resolve({ Cookie: "replacement-session" });
      assert.equal(await pending, false);
      assert.equal(writes, 0);
      assert.equal(mail.busy.peek(), false);
      assert.equal(mail.error.peek(), null);
      assert.equal(mail.notice.peek(), "");
      assert.equal(model.review.peek(), null);
      assert.equal(await model.confirm(target), false);
    } finally {
      model[Symbol.dispose]();
      mail[Symbol.dispose]();
    }
  });

  test(`${kind} cleanup stops before its next page after a review is replaced`, async () => {
    const held = deferred<Record<string, string>>(),
      entered = deferred<void>();
    let headerReads = 0,
      writes = 0;
    const mail = new MailModel(
      createApiClient({
        baseUrl: "https://local.test",
        headers: () => {
          headerReads++;
          if (headerReads === 2) {
            entered.resolve();
            return held.promise;
          }
          return {};
        },
        fetch: async (_url, init) => {
          writes++;
          if (kind !== "message")
            assert.deepEqual(JSON.parse(String(init?.body)), { workspaceId: "workspace" });
          return json(
            kind !== "message"
              ? { deleted: 0, kept: 0, more: true }
              : { deleted: false, more: true },
          );
        },
      }),
    );
    mail.status.value = "ready";
    const context = signal<string | null>("scope"),
      workspace = signal<string | null>("workspace");
    const model = new MailErasureReviewModel(mail, context, workspace);
    try {
      if (kind === "trash") model.trash();
      else if (kind === "spam") model.spam();
      else model.message({ id: "mail", subject: "Private" });
      const target = model.review.peek()!;
      const pending = model.confirm(target);
      await entered.promise;
      assert.equal(mail.notice.peek(), "Removing draft history…");
      context.value = "replacement";
      assert.equal(mail.notice.peek(), "");
      held.resolve({});
      assert.equal(await pending, false);
      assert.equal(writes, 1);
      assert.equal(mail.busy.peek(), false);
      assert.equal(mail.error.peek(), null);
      assert.equal(model.review.peek(), null);
    } finally {
      model[Symbol.dispose]();
      mail[Symbol.dispose]();
    }
  });
}

for (const folder of ["trash", "spam"] as const)
  test(`an explicit current ${folder} review binds every page to the reviewed workspace and closes only on completion`, async () => {
    let pages = 0;
    const mail = new MailModel(
      createApiClient({
        baseUrl: "https://local.test",
        fetch: async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path !== `/api/mail/${folder}/empty`) return reading(path);
          assert.deepEqual(JSON.parse(String(init?.body)), { workspaceId: "reviewed-workspace" });
          pages++;
          return json({ deleted: pages === 2 ? 1 : 0, kept: 0, more: pages === 1 });
        },
      }),
    );
    mail.status.value = "ready";
    const model = new MailErasureReviewModel(mail, signal("scope"), signal("reviewed-workspace"));
    try {
      model[folder]();
      const current = model.review.peek()!;
      assert.equal(model.folderReview.peek(), current);
      assert.equal(model.trashReview.peek(), folder === "trash" ? current : null);
      assert.equal(await model.confirm(current), true);
      assert.equal(pages, 2);
      assert.equal(model.review.peek(), null);
      assert.equal(mail.notice.peek(), "1 message deleted forever.");
      assert.equal(await model.confirm(current), false);
      assert.equal(pages, 2);
    } finally {
      model[Symbol.dispose]();
      mail[Symbol.dispose]();
    }
  });
