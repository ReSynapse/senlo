import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import * as contracts from "../../src/core/contracts/mail.ts";

async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp("draft-conflict@example.test");
  const response = await t.request("/api/mailboxes", { cookie: owner.cookie });
  const { mailboxes } = contracts.listMailboxes.response.parse(await response.json());
  const body = {
    mailboxId: mailboxes[0]!.id,
    to: "one@example.test",
    cc: "",
    bcc: "hidden@example.test",
    subject: "Original",
    text: "Original draft",
    replyToId: null,
  };
  const call = (path: string, method: string, data: unknown, cookie = owner.cookie) =>
    t.request(path, { method, cookie, body: JSON.stringify(data) });
  const created = await call("/api/mail/drafts", "POST", {
    requestId: crypto.randomUUID(),
    ...body,
  });
  assert.equal(created.status, 201);
  const draft = contracts.createDraft.response.parse(await created.json()).message;
  const read = async () => {
    const result = await t.request(`/api/mail/${draft.id}`, { cookie: owner.cookie });
    return contracts.getMail.response.parse(await result.json()).message;
  };
  const edit = (data: unknown) => call(`/api/mail/drafts/${draft.id}`, "PUT", data);
  return { ...t, owner, body, draft, call, read, edit };
}

test("a stale human save cannot overwrite newer recipients or text", async () => {
  const t = await setup();
  try {
    const latest = { ...t.body, to: "two@example.test", bcc: "", text: "Newer reviewed draft" };
    const first = await t.edit({ ...latest, expected: t.body });
    assert.equal(first.status, 200);
    const newer = contracts.editDraft.response.parse(await first.json()).message;
    const stale = await t.edit({ ...t.body, text: "Stale tab edit", expected: t.body });
    assert.equal(stale.status, 409, await stale.clone().text());
    assert.deepEqual(await t.read(), newer);
    assert.equal(t.outbox.filter((item) => item.template === "user-message").length, 0);
    // Reviewing the current content is a new explicit opportunity to save.
    const reviewed = await t.edit({ ...latest, text: "Merged by the person", expected: latest });
    assert.equal(reviewed.status, 200, await reviewed.clone().text());
  } finally {
    await t.dispose();
  }
});

test("concurrent human saves of the same snapshot admit only one different version", async () => {
  const t = await setup();
  try {
    const responses = await Promise.all([
      t.edit({ ...t.body, text: "First contender", expected: t.body }),
      t.edit({ ...t.body, text: "Second contender", expected: t.body }),
    ]);
    assert.deepEqual(responses.map((item) => item.status).sort(), [200, 409]);
    const winner = contracts.editDraft.response.parse(
      await responses.find((item) => item.status === 200)!.json(),
    ).message;
    assert.deepEqual(await t.read(), winner);
    assert.equal(winner.sendRevision, t.draft.sendRevision + 1);
  } finally {
    await t.dispose();
  }
});

test("every editable field participates in the draft precondition", async () => {
  const t = await setup();
  try {
    for (const key of Object.keys(t.body) as (keyof typeof t.body)[]) {
      const result = await t.edit({
        ...t.body,
        text: "Must not replace the saved message",
        expected: { ...t.body, [key]: `${t.body[key] ?? ""}changed` },
      });
      assert.equal(result.status, 409, `${key}: ${await result.clone().text()}`);
    }
    assert.deepEqual(await t.read(), t.draft);
  } finally {
    await t.dispose();
  }
});

test("file-only changes do not pretend the reviewed draft text changed", async () => {
  const t = await setup();
  try {
    const uploaded = await t.call(`/api/mail/${t.draft.id}/attachments`, "POST", {
      filename: "kept.txt",
      type: "text/plain",
      content: "a2VwdA==",
    });
    assert.equal(uploaded.status, 201, await uploaded.clone().text());
    assert.ok((await t.read()).sendRevision > t.draft.sendRevision);
    const edited = await t.edit({ ...t.body, text: "Text after attaching", expected: t.body });
    assert.equal(edited.status, 200, await edited.clone().text());
    const files = await t.request(`/api/mail/${t.draft.id}/attachments`, {
      cookie: t.owner.cookie,
    });
    const list = (await files.json()) as { attachments: { filename: string }[] };
    assert.deepEqual(
      list.attachments.map((item) => item.filename),
      ["kept.txt"],
    );
  } finally {
    await t.dispose();
  }
});

test("draft editing requires a complete snapshot and current workspace ownership", async () => {
  const t = await setup();
  try {
    const other = await t.signUp("foreign-draft-conflict@example.test");
    const foreign = await t.call(
      `/api/mail/drafts/${t.draft.id}`,
      "PUT",
      {
        ...t.body,
        expected: t.body,
      },
      other.cookie,
    );
    assert.equal(foreign.status, 404);
    assert.equal((await t.edit(t.body)).status, 422);
    assert.equal((await t.edit({ ...t.body, expected: { text: t.body.text } })).status, 422);
    assert.deepEqual(await t.read(), t.draft);
  } finally {
    await t.dispose();
  }
});
