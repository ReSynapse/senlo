import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox } from "../../src/worker/db/schema/index.ts";

async function fixture() {
  const t = await createTestApp();
  const owner = await t.signUp("erasure-context@example.test");
  owner.cookie = await t.verifyEmail("erasure-context@example.test", owner.cookie);
  const db = createDb(t.env.DB);
  await t.request("/api/mailboxes", { cookie: owner.cookie });
  const [original] = await db.select().from(mailbox);
  assert.ok(original);
  const created = await t.request("/api/auth/organization/create", {
    cookie: owner.cookie,
    method: "POST",
    body: JSON.stringify({ name: "Second erasure workspace", slug: "second-erasure-workspace" }),
  });
  assert.equal(created.status, 200, await created.clone().text());
  owner.cookie = mergeCookies(owner.cookie, created);
  const second = (await created.json()) as { id: string };
  const secondBox = crypto.randomUUID();
  await db.insert(mailbox).values({
    id: secondBox,
    organizationId: second.id,
    address: "second@erasure.example.test",
    name: "Second",
  });
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  for (const [i, organizationId, mailboxId] of [
    [0, original.organizationId, original.id],
    [1, second.id, secondBox],
  ] as const)
    await db.insert(mail).values({
      id: ids[i]!,
      organizationId,
      mailboxId,
      from: "sender@example.test",
      to: "owner@example.test",
      subject: `Owned ${i}`,
      text: `Private ${i}`,
      folder: "trash",
      receivedAt: new Date().toISOString(),
    });
  const switchTo = async (organizationId: string) => {
    const response = await t.request("/api/auth/organization/set-active", {
      cookie: owner.cookie,
      method: "POST",
      body: JSON.stringify({ organizationId }),
    });
    assert.equal(response.status, 200);
    owner.cookie = mergeCookies(owner.cookie, response);
  };
  const empty = (body: unknown) =>
    t.request("/api/mail/trash/empty", {
      cookie: owner.cookie,
      method: "POST",
      body: JSON.stringify(body),
    });
  const remaining = async () =>
    (await db.select({ id: mail.id }).from(mail)).map((row) => row.id).sort();
  return { ...t, owner, original, second, ids, switchTo, empty, remaining };
}

test("Empty trash refuses a workspace change in the shared session instead of deleting another workspace", async () => {
  const t = await fixture();
  try {
    // The first workspace supplied the confirmation; another tab selects the second.
    await t.switchTo(t.second.id);
    const response = await t.empty({ workspaceId: t.original.organizationId });
    assert.equal(
      response.status,
      409,
      `A stale workspace review must refuse deletion: ${await response.clone().text()}`,
    );
    assert.deepEqual(await t.remaining(), [...t.ids].sort());
    const accepted = await t.empty({ workspaceId: t.second.id });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { deleted: 1, kept: 0, more: false });
    assert.deepEqual(await t.remaining(), [t.ids[0]]);
  } finally {
    await t.dispose();
  }
});

test("Empty trash fails closed for missing, malformed and foreign reviewed workspace IDs", async () => {
  const t = await fixture();
  try {
    for (const body of [{}, { workspaceId: "" }, { workspaceId: "x".repeat(65) }])
      assert.equal((await t.empty(body)).status, 422);
    assert.equal((await t.empty({ workspaceId: "unknown-workspace" })).status, 409);
    const denied = await t.request("/api/mail/trash/empty", {
      method: "POST",
      body: JSON.stringify({ workspaceId: t.original.organizationId }),
    });
    assert.equal(denied.status, 401);
    assert.deepEqual(await t.remaining(), [...t.ids].sort());
  } finally {
    await t.dispose();
  }
});

test("a shared-session workspace switch between known cleanup pages cannot continue into another Trash", async () => {
  const t = await fixture();
  try {
    await t.switchTo(t.original.organizationId);
    for (let i = 0; i < 51; i++)
      await t.env.DB.prepare(`INSERT INTO agent_draft_operation
      (id,user_id,organization_id,client_key,request_id,kind,intent,mail_id,applied_revision,created_at)
      VALUES(?,?,?,?,?,'edit',?,?,0,?)`)
        .bind(
          crypto.randomUUID(),
          t.original.userId,
          t.original.organizationId,
          "webmcp",
          crypto.randomUUID(),
          JSON.stringify({ text: `Private choice ${i}` }),
          t.ids[0],
          Date.now(),
        )
        .run();
    const first = await t.empty({ workspaceId: t.original.organizationId });
    assert.deepEqual(await first.json(), { deleted: 0, kept: 0, more: true });
    await t.switchTo(t.second.id);
    assert.equal((await t.empty({ workspaceId: t.original.organizationId })).status, 409);
    assert.deepEqual(await t.remaining(), [...t.ids].sort());
    await t.switchTo(t.original.organizationId);
    const finished = await t.empty({ workspaceId: t.original.organizationId });
    assert.deepEqual(await finished.json(), { deleted: 1, kept: 0, more: false });
    assert.deepEqual(await t.remaining(), [t.ids[1]]);
  } finally {
    await t.dispose();
  }
});
