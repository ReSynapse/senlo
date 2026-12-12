import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  agentDraftOperation,
  mail,
  mailbox,
  member,
  session,
} from "../../src/worker/db/schema/index.ts";
import { listAgentDrafts } from "../../src/core/contracts/agents.ts";

const uuid = () => crypto.randomUUID();
async function fixture() {
  const t = await createTestApp();
  const a = await t.signUp(`review-${uuid()}@example.test`);
  const db = createDb(t.env.DB);
  const [found] = await db.select().from(member);
  assert.ok(found);
  const actor = found;
  const box = uuid();
  await db.insert(mailbox).values({
    id: box,
    organizationId: actor.organizationId,
    name: "Draft review",
    address: `${box}@example.test`,
  });
  async function seed(n = 0) {
    const id = uuid();
    await db.insert(mail).values({
      id,
      organizationId: actor.organizationId,
      mailboxId: box,
      from: "owner@example.test",
      to: "recipient@example.test",
      subject: `Draft ${n}`,
      text: "PRIVATE-BODY",
      bcc: "PRIVATE-BCC@example.test",
      folder: "drafts",
      originFolder: "drafts",
      receivedAt: new Date().toISOString(),
    });
    await operation(id, 1000 + n);
    return id;
  }
  async function operation(
    id: string,
    at: number,
    extra: Partial<typeof agentDraftOperation.$inferInsert> = {},
  ) {
    const operationId = uuid();
    await db.insert(agentDraftOperation).values({
      id: operationId,
      userId: actor.userId,
      organizationId: actor.organizationId,
      mailId: id,
      requestId: uuid(),
      kind: "create",
      clientKey: "webmcp",
      intent: "PRIVATE-INTENT",
      appliedRevision: 0,
      createdAt: at,
      ...extra,
    });
    return operationId;
  }
  async function list(query = "", cookie = a.cookie) {
    const response = await t.request(`/api/agent/drafts${query}`, { cookie });
    assert.equal(response.status, 200, await response.clone().text());
    const raw = await response.text();
    for (const secret of ["PRIVATE-BODY", "PRIVATE-BCC", "PRIVATE-INTENT", "webmcp", "mcp:"])
      assert.ok(!raw.includes(secret));
    return listAgentDrafts.response.parse(JSON.parse(raw));
  }
  return { ...t, a, db, actor, seed, operation, list };
}
test("personal review lists live drafts once with current titles, revision and delivery status", async (ctx) => {
  const t = await fixture();
  ctx.after(t.dispose);
  const id = await t.seed();
  await t.operation(id, 2000, {
    kind: "edit",
    appliedRevision: 1,
    clientKey: "mcp:PRIVATE-CLIENT",
    intent: "expired-v1:content-free",
  });
  await t.db
    .update(mail)
    .set({ subject: "Human revision", sendRevision: 2, deliveryState: "unknown" })
    .where(eq(mail.id, id));
  const page = await t.list();
  assert.deepEqual(page, {
    drafts: [
      {
        id,
        subject: "Human revision",
        kind: "edit",
        via: "connection",
        preparedAt: 2000,
        changed: true,
        sendNeedsReview: true,
      },
    ],
    nextCursor: null,
  });
  // Reads do not create a draft, send claim, grant, or retry operation.
  assert.equal((await t.db.select().from(agentDraftOperation)).length, 2);
  assert.equal(t.outbox.filter((item) => item.template === "user-message").length, 0);
  for (const folder of ["sent", "trash"] as const) {
    await t.db.update(mail).set({ folder }).where(eq(mail.id, id));
    assert.deepEqual((await t.list()).drafts, []);
  }
  await t.db.delete(mail).where(eq(mail.id, id));
  assert.deepEqual((await t.list()).drafts, []);
  assert.equal((await t.db.select().from(agentDraftOperation)).length, 2);
});
test("deduplication precedes keyset pagination, including equal operation timestamps", async (ctx) => {
  const t = await fixture();
  ctx.after(t.dispose);
  const ids = [];
  for (let n = 0; n < 33; n++) {
    const id = await t.seed(n);
    ids.push(id);
    await t.operation(id, 4000, { kind: "edit" });
  }
  const first = await t.list();
  assert.equal(first.drafts.length, 30);
  assert.ok(first.nextCursor);
  const second = await t.list(`?cursor=${encodeURIComponent(first.nextCursor)}`);
  assert.equal(second.drafts.length, 3);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(new Set([...first.drafts, ...second.drafts].map((row) => row.id)), new Set(ids));
});
test("review requires a session, validates cursors, and isolates members and organizations", async (ctx) => {
  const t = await fixture();
  ctx.after(t.dispose);
  await t.seed();
  assert.equal((await t.request("/api/agent/drafts")).status, 401);
  for (const cursor of ["invalid", `9007199254740992:${uuid()}`, `1:${"a".repeat(36)}`])
    assert.equal(
      (
        await t.request(`/api/agent/drafts?cursor=${encodeURIComponent(cursor)}`, {
          cookie: t.a.cookie,
        })
      ).status,
      422,
    );
  const other = await t.signUp(`other-${uuid()}@example.test`);
  const [otherMember] = (await t.db.select().from(member)).filter(
    (row) => row.userId !== t.actor.userId,
  );
  assert.ok(otherMember);
  // Even malformed journal associations cannot expose another workspace's title.
  const own = await t.seed(1);
  await t.operation(own, 9999, {
    userId: otherMember.userId,
    organizationId: otherMember.organizationId,
  });
  assert.deepEqual((await t.list("", other.cookie)).drafts, []);
  await t.db.insert(member).values({
    id: uuid(),
    organizationId: t.actor.organizationId,
    userId: otherMember.userId,
    role: "member",
    createdAt: new Date(),
  });
  await t.db
    .update(session)
    .set({ activeOrganizationId: t.actor.organizationId })
    .where(eq(session.userId, otherMember.userId));
  assert.deepEqual((await t.list("", other.cookie)).drafts, []);
  // An ordinary member can review their own agent work in the shared workspace.
  await t.operation(own, 10000, { userId: otherMember.userId });
  assert.equal((await t.list("", other.cookie)).drafts[0]?.id, own);
  await t.db.delete(member).where(eq(member.userId, otherMember.userId));
  assert.equal((await t.request("/api/agent/drafts", { cookie: other.cookie })).status, 403);
});
/** Preserve real D1 execution; revoke authority after the private query settles. */
function afterReviewRead(db: D1Database, revoke: () => Promise<unknown>) {
  let used = false;
  function statement(raw: D1PreparedStatement, query: string): D1PreparedStatement {
    return new Proxy(raw, {
      get(target, key) {
        if (key === "bind")
          return (...values: unknown[]) => statement(target.bind(...values), query);
        if (key === "all" && query.includes("row_number() OVER"))
          return async () => {
            const result = await target.all();
            if (!used) {
              used = true;
              await revoke();
            }
            return result;
          };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (query: string) => statement(target.prepare(query), query);
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
test("a read cannot return private rows after membership, workspace or session authority changes", async () => {
  for (const change of ["membership", "workspace", "session"]) {
    const t = await fixture();
    try {
      await t.seed();
      const raw = t.env.DB;
      let revoked = false;
      t.env.DB = afterReviewRead(raw, async () => {
        revoked = true;
        return change === "membership"
          ? t.db.delete(member).where(eq(member.userId, t.actor.userId))
          : change === "session"
            ? t.db.delete(session).where(eq(session.userId, t.actor.userId))
            : t.db
                .update(session)
                .set({ activeOrganizationId: null })
                .where(eq(session.userId, t.actor.userId));
      });
      const response = await t.request("/api/agent/drafts", { cookie: t.a.cookie });
      assert.equal(revoked, true);
      assert.ok(response.status >= 400, await response.clone().text());
      assert.ok(!(await response.text()).includes("Draft 0"));
    } finally {
      await t.dispose();
    }
  }
});
