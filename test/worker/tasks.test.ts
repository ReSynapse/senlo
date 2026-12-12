import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { member } from "../../src/worker/db/schema/auth.ts";
import { mailbox, mail } from "../../src/worker/db/schema/mail.ts";
import { notionTask, notionTaskAttempt } from "../../src/worker/db/schema/notion.ts";
import { listWorkspaceTasks } from "../../src/core/contracts/tasks.ts";
const uuid = () => crypto.randomUUID();
async function fixture() {
  const t = await createTestApp();
  const email = `tasks-${uuid()}@example.test`,
    signed = await t.signUp(email),
    cookie = await t.verifyEmail(email, signed.cookie);
  const me = (await (await t.request("/api/me", { cookie })).json()) as { user: { id: string } };
  const db = createDb(t.env.DB);
  const [membership] = await db.select().from(member).where(eq(member.userId, me.user.id));
  assert.ok(membership);
  const org = membership.organizationId,
    box = uuid(),
    source = uuid();
  await db
    .insert(mailbox)
    .values({ id: box, organizationId: org, address: `${box}@example.test`, name: "Task sources" });
  await db.insert(mail).values({
    id: source,
    organizationId: org,
    mailboxId: box,
    from: "source@example.test",
    to: email,
    subject: "Source conversation",
    text: "SENSITIVE-BODY",
    bcc: "SENSITIVE-BCC@example.test",
    receivedAt: new Date().toISOString(),
  });
  async function seed(
    state:
      | "created"
      | "unknown"
      | "writing"
      | "preparing"
      | "cancelled"
      | "not_created" = "created",
    leaseUntil = 0,
    mailSource = source,
  ) {
    const id = uuid(),
      attemptId = uuid(),
      dataSourceId = uuid(),
      page = state === "created" ? uuid() : null;
    await db.insert(notionTask).values({
      id,
      organizationId: org,
      mailId: mailSource,
      sourceMailId: mailSource,
      sourceIdentity: uuid(),
      workspaceId: dataSourceId,
      dataSourceId,
      reference: uuid(),
      state: state === "created" ? "created" : "open",
      activeAttemptId: attemptId,
      pageId: page,
      createdAt: 1000,
      updatedAt: 2000,
    });
    await db.insert(notionTaskAttempt).values({
      id: attemptId,
      organizationId: org,
      taskId: id,
      mappingRevision: 1,
      tokenGeneration: 1,
      state,
      inputHash: "SENSITIVE-INPUT-HASH",
      payload: {
        snapshot: {
          title: `Task ${id}`,
          notes: "SENSITIVE-SELECTED-NOTES",
          projectId: null,
          assigneeIds: [],
          dueDate: null,
          workspaceId: dataSourceId,
          dataSourceId,
          mappingRevision: 1,
          sourceMailId: mailSource,
          sourceUrl: `https://app.test/app?mail=${mailSource}`,
          reference: "SENSITIVE-REFERENCE",
        },
        fields: {
          title: "title",
          project: null,
          assignees: null,
          due: null,
          source: "source",
          reference: "reference",
        },
        schemaHash: "SENSITIVE-SCHEMA",
      },
      attemptToken: "SENSITIVE-CLAIM",
      leaseUntil,
      pageId: page,
      evidencePageIds: [],
      createdAt: 1000,
      updatedAt: 2000,
    });
    return { id, attemptId };
  }
  async function list(query = "") {
    const response = await t.request(`/api/tasks${query}`, { cookie });
    assert.equal(response.status, 200, await response.clone().text());
    return listWorkspaceTasks.response.parse(await response.json());
  }
  return { ...t, cookie, org, db, source, box, seed, list };
}
test("task activity requires a live verified session and rejects malformed queries", async () => {
  const t = await fixture();
  try {
    assert.equal((await t.request("/api/tasks")).status, 401);
    const unverified = await t.signUp(`unverified-${uuid()}@example.test`);
    assert.equal((await t.request("/api/tasks", { cookie: unverified.cookie })).status, 404);
    for (const query of [
      "?cursor=nope",
      "?filter=complete",
      "?sourceMailId=",
      `?sourceMailId=${"a".repeat(65)}`,
      "?cursor=9999999999999999:30000000-0000-4000-8000-000000000001",
    ])
      assert.equal((await t.request("/api/tasks" + query, { cookie: t.cookie })).status, 422);
    t.env.SERVICE_MODE = "recovery";
    assert.equal((await t.request("/api/tasks", { cookie: t.cookie })).status, 503);
  } finally {
    await t.dispose();
  }
});
test("source task reads require an owned email, retain status filters and never include another conversation", async () => {
  const t = await fixture();
  try {
    const other = uuid();
    await t.db.insert(mail).values({
      id: other,
      organizationId: t.org,
      mailboxId: t.box,
      from: "other@example.test",
      to: "owner@example.test",
      subject: "Other conversation",
      text: "PRIVATE-OTHER-BODY",
      receivedAt: new Date().toISOString(),
    });
    const created = await t.seed(),
      unknown = await t.seed("unknown");
    await t.seed("created", 0, other);
    const query = `?sourceMailId=${t.source}`;
    assert.deepEqual(
      new Set((await t.list(query)).tasks.map((row) => row.id)),
      new Set([created.id, unknown.id]),
    );
    assert.deepEqual(
      (await t.list(`${query}&filter=needs_review`)).tasks.map((row) => row.id),
      [unknown.id],
    );
    assert.equal((await t.list(`?sourceMailId=${other}`)).tasks.length, 1);
    const email = `source-foreign-${uuid()}@example.test`,
      signed = await t.signUp(email),
      cookie = await t.verifyEmail(email, signed.cookie);
    assert.equal((await t.request(`/api/tasks${query}`, { cookie })).status, 404);
    assert.equal(
      (await t.request(`/api/tasks?sourceMailId=${uuid()}`, { cookie: t.cookie })).status,
      404,
    );
    await t.db.delete(mail).where(eq(mail.id, t.source));
    assert.equal((await t.request(`/api/tasks${query}`, { cookie: t.cookie })).status, 404);
    assert.equal((await t.list()).tasks.length, 3);
    const [attempt] = await t.db
      .select()
      .from(notionTaskAttempt)
      .where(eq(notionTaskAttempt.id, unknown.attemptId));
    assert.equal(attempt!.state, "unknown");
    assert.equal(attempt!.revision, 0);
    assert.doesNotMatch(
      JSON.stringify(t.logs),
      /PRIVATE-OTHER-BODY|Other conversation|Source conversation/,
    );
  } finally {
    await t.dispose();
  }
});
test("activity allowlists fields, keeps source links and survives deleted mail without provider calls", async () => {
  const t = await fixture();
  try {
    const task = await t.seed();
    const response = await t.request("/api/tasks", { cookie: t.cookie });
    const raw = await response.text();
    assert.doesNotMatch(raw, /SENSITIVE|ciphertext|token|payload|fingerprint/);
    const listed = listWorkspaceTasks.response.parse(JSON.parse(raw));
    assert.equal(listed.tasks[0]!.id, task.id);
    assert.deepEqual(listed.tasks[0]!.source, { id: t.source, subject: "Source conversation" });
    assert.match(listed.tasks[0]!.pageUrl!, /^https:\/\/www\.notion\.so\/[a-f0-9]{32}$/);
    await t.db.delete(mail).where(eq(mail.id, t.source));
    assert.equal((await t.list()).tasks[0]!.source, null);
    assert.equal((await t.list()).tasks[0]!.state, "created");
    assert.doesNotMatch(JSON.stringify(t.logs), /SENSITIVE|Task [a-f0-9-]{36}|Source conversation/);
  } finally {
    await t.dispose();
  }
});
test("other workspaces and corrupt foreign pointers cannot leak task or mail data", async () => {
  const t = await fixture();
  try {
    await t.seed();
    const email = `foreign-${uuid()}@example.test`,
      signed = await t.signUp(email),
      cookie = await t.verifyEmail(email, signed.cookie);
    const response = await t.request("/api/tasks", { cookie });
    assert.equal(response.status, 200);
    assert.equal(listWorkspaceTasks.response.parse(await response.json()).tasks.length, 0);
    const me = (await (await t.request("/api/me", { cookie })).json()) as { user: { id: string } };
    const [foreign] = await t.db.select().from(member).where(eq(member.userId, me.user.id));
    assert.ok(foreign);
    // A foreign canonical pointer must not join an unrelated private attempt.
    const current = await t.seed();
    await t.db
      .update(notionTask)
      .set({ organizationId: foreign.organizationId })
      .where(eq(notionTask.id, current.id));
    const foreignList = listWorkspaceTasks.response.parse(
      await (await t.request("/api/tasks", { cookie })).json(),
    );
    assert.equal(foreignList.tasks.length, 0);
    // Ordinary verified members may read the workspace history, without inheriting provider administration.
    const membershipId = uuid();
    await t.db.insert(member).values({
      id: membershipId,
      organizationId: t.org,
      userId: me.user.id,
      role: "member",
      createdAt: new Date(),
    });
    assert.equal(
      (
        await t.request("/api/auth/organization/set-active", {
          cookie,
          method: "POST",
          body: JSON.stringify({ organizationId: t.org }),
        })
      ).status,
      200,
    );
    const shared = listWorkspaceTasks.response.parse(
      await (await t.request("/api/tasks", { cookie })).json(),
    );
    assert.equal(shared.tasks.length, 1);
    await t.db.delete(member).where(eq(member.id, membershipId));
    assert.equal((await t.request("/api/tasks", { cookie })).status, 403);
  } finally {
    await t.dispose();
  }
});
