import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { member } from "../../src/worker/db/schema/auth.ts";
import { mailbox, mail } from "../../src/worker/db/schema/mail.ts";
import { notionOAuthState } from "../../src/worker/db/schema/notion.ts";
import { createNotionCredentialVault } from "../../src/worker/notion-credentials.ts";
import * as c from "../../src/core/contracts/notion.ts";
import type { NotionStoredTaskPayload } from "../../src/worker/notion-types.ts";

const mappingFields = {
  title: "title",
  source: "source",
  reference: "ref",
  project: null,
  assignees: null,
  due: null,
};

const workspaceId = "20000000-0000-4000-8000-000000000001";
async function setup() {
  let factories = 0,
    exchanges = 0,
    reads = 0,
    writes = 0,
    queries = 0;
  let create: (payload: NotionStoredTaskPayload) => Promise<{ pageId: string }> = async () => {
    throw new Error("Unexpected create request.");
  };
  let find: () => Promise<{ pageIds: string[]; complete: boolean }> = async () => {
    throw new Error("Unexpected task query.");
  };
  const t = await createTestApp(
    { MOBILE_APP_SCHEME: "senlo" },
    {
      notion: (env) => {
        factories++;
        return {
          provider: {
            dataSource: async (_token, id) => {
              reads++;
              return {
                id,
                name: "Synthetic tasks",
                properties: [
                  { id: "title", name: "Name", type: "title", relatedDataSourceId: null },
                  { id: "source", name: "Source", type: "url", relatedDataSourceId: null },
                  { id: "ref", name: "Reference", type: "rich_text", relatedDataSourceId: null },
                ],
              };
            },
            createTask: async (_token, payload) => {
              writes++;
              return create(payload);
            },
            findTask: async () => {
              queries++;
              return find();
            },
          },
          vault: createNotionCredentialVault(env, Buffer.alloc(32, 9).toString("base64")),
          oauth: {
            authorizeUrl: (state) => `https://api.notion.com/v1/oauth/authorize?state=${state}`,
            exchange: async () => {
              exchanges++;
              return {
                accessToken: "SENSITIVE-ACCESS",
                refreshToken: "SENSITIVE-REFRESH",
                workspaceId,
                workspaceName: "Chosen workspace",
                botId: workspaceId,
              };
            },
            refresh: async () => {
              throw new Error("No implicit refresh is allowed.");
            },
          },
        };
      },
    },
  );
  const signed = await t.signUp("notion.owner@example.test", "NotionOwner");
  const cookie = await t.verifyEmail("notion.owner@example.test", signed.cookie);
  const other = await t.signUp("notion.other@example.test", "NotionOther");
  const foreignCookie = await t.verifyEmail("notion.other@example.test", other.cookie);
  async function call(path: string, body?: unknown, credential = cookie) {
    return t.request(path, {
      cookie: credential,
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function begin(channel: "web" | "native" = "web") {
    const response = await call(c.beginNotionConnection.path, { id: crypto.randomUUID(), channel });
    assert.equal(response.status, 200, await response.clone().text());
    const result = c.beginNotionConnection.response.parse(await response.json());
    return { ...result, state: new URL(result.authorizeUrl).searchParams.get("state")! };
  }
  return {
    ...t,
    cookie,
    foreignCookie,
    call,
    begin,
    factories: () => factories,
    exchanges: () => exchanges,
    reads: () => reads,
    writes: () => writes,
    queries: () => queries,
    create: (handler: typeof create) => {
      create = handler;
    },
    find: (handler: typeof find) => {
      find = handler;
    },
  };
}

async function taskFixture() {
  const t = await setup(),
    begin = await t.begin();
  assert.equal(
    (
      await t.call(c.completeNotionConnection.path, {
        id: begin.id,
        state: begin.state,
        code: "chosen-code",
      })
    ).status,
    200,
  );
  const settings = c.getNotionSettings.response.parse(
    await (await t.call(c.getNotionSettings.path)).json(),
  );
  assert.ok(settings.connection);
  const mappingResponse = await t.call(c.saveNotionMapping.path, {
    id: crypto.randomUUID(),
    connectionId: settings.connection.id,
    connectionRevision: settings.connection.revision,
    dataSourceId: workspaceId,
    fields: mappingFields,
    enabled: true,
    revision: null,
  });
  assert.equal(mappingResponse.status, 200, await mappingResponse.clone().text());
  const { mapping } = c.saveNotionMapping.response.parse(await mappingResponse.json());
  const db = createDb(t.env.DB),
    me = (await (await t.call("/api/me")).json()) as { user: { id: string } };
  const [membership] = await db.select().from(member).where(eq(member.userId, me.user.id));
  assert.ok(membership);
  const boxId = crypto.randomUUID(),
    mailId = crypto.randomUUID();
  await db.insert(mailbox).values({
    id: boxId,
    organizationId: membership.organizationId,
    address: `${boxId}@example.test`,
    name: "Task source",
  });
  await db.insert(mail).values({
    id: mailId,
    organizationId: membership.organizationId,
    mailboxId: boxId,
    from: "source@example.test",
    to: "owner@example.test",
    subject: "Private source",
    bcc: "SENSITIVE-BCC@example.test",
    text: "SENSITIVE-FULL-BODY",
    receivedAt: new Date().toISOString(),
    source: "import",
  });
  t.create(async () => ({ pageId: "20000000-0000-4000-8000-000000000002" }));
  t.find(async () => ({ pageIds: [], complete: true }));
  const input = {
    id: crypto.randomUUID(),
    mappingId: mapping.id,
    mappingRevision: mapping.revision,
    title: "Reviewed task",
    notes: "Chosen notes",
    projectId: null,
    assigneeIds: [],
    dueDate: null,
  };
  return {
    ...t,
    input,
    mailId,
    mapping,
    db,
    userId: me.user.id,
    org: membership.organizationId,
    path: `/api/mail/${mailId}/notion-task`,
    options: `/api/notion/task-options?kind=assignees&mappingId=${mapping.id}&mappingRevision=${mapping.revision}`,
  };
}

test("task APIs require current verified membership, strict bounded input and owned source/attempt IDs before factories", async () => {
  const t = await taskFixture();
  try {
    const factories = t.factories();
    assert.equal((await t.request(t.path)).status, 401);
    assert.equal(
      (await t.request(t.path, { method: "POST", body: JSON.stringify(t.input) })).status,
      401,
    );
    assert.equal((await t.call(t.path, undefined, t.foreignCookie)).status, 404);
    assert.equal((await t.call(t.path, t.input, t.foreignCookie)).status, 404);
    assert.equal((await t.call(t.path, { ...t.input, organizationId: "spoof" })).status, 422);
    assert.equal((await t.call(t.path, { ...t.input, notes: "x".repeat(17_000) })).status, 413);
    assert.equal((await t.call(t.path, { ...t.input, id: "bad" })).status, 422);
    assert.equal(
      (
        await t.call(
          `/api/notion/task-attempts/${t.input.id}/reconcile`,
          { revision: 0 },
          t.foreignCookie,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await t.call(
          `/api/notion/task-attempts/${t.input.id}/retry`,
          { ...t.input, id: crypto.randomUUID(), revision: 0 },
          t.foreignCookie,
        )
      ).status,
      404,
    );
    const unverified = await t.signUp("task.unverified@example.test");
    assert.equal((await t.call(t.path, t.input, unverified.cookie)).status, 404);
    assert.equal(t.factories(), factories);
    assert.equal(t.writes(), 0);
    assert.equal(t.queries(), 0);
  } finally {
    await t.dispose();
  }
});

test("destination API enforces authenticated verified admin authority and bounded input before constructing provider ports", async () => {
  const t = await setup();
  try {
    assert.equal((await t.request(`/api/notion/data-sources/${workspaceId}`)).status, 401);
    assert.equal(
      (await t.request(c.saveNotionMapping.path, { method: "POST", body: "{}" })).status,
      401,
    );
    assert.equal((await t.call("/api/notion/data-sources/invalid")).status, 422);
    assert.equal(
      (await t.call(c.saveNotionMapping.path, { padding: "x".repeat(5000) })).status,
      413,
    );
    assert.equal((await t.call(c.saveNotionMapping.path, {})).status, 422);
    const unverified = await t.signUp("mapping.unverified@example.test");
    assert.equal(
      (await t.call(`/api/notion/data-sources/${workspaceId}`, undefined, unverified.cookie))
        .status,
      404,
    );
    const me = (await (await t.call("/api/me")).json()) as { user: { id: string } };
    await createDb(t.env.DB)
      .update(member)
      .set({ role: "member" })
      .where(eq(member.userId, me.user.id));
    assert.equal((await t.call(`/api/notion/data-sources/${workspaceId}`)).status, 403);
    assert.equal(t.factories(), 0);
    assert.equal(t.reads(), 0);
  } finally {
    await t.dispose();
  }
});

test("Notion settings and connection routes require current server authority and bounded strict input", async () => {
  const t = await setup();
  try {
    assert.equal((await t.request(c.getNotionSettings.path)).status, 401);
    const settings = c.getNotionSettings.response.parse(
      await (await t.call(c.getNotionSettings.path)).json(),
    );
    assert.equal(settings.available, true);
    assert.equal(settings.canManage, true);
    assert.equal(settings.connection, null);
    assert.equal(t.factories(), 0);
    const unverified = await t.signUp("notion.unverified@example.test", "Unverified");
    assert.equal(
      (await t.call(c.beginNotionConnection.path, { id: crypto.randomUUID() }, unverified.cookie))
        .status,
      404,
    );
    assert.equal(
      (await t.call(c.beginNotionConnection.path, { id: crypto.randomUUID(), userId: "spoof" }))
        .status,
      422,
    );
    assert.equal((await t.call(c.beginNotionConnection.path, { id: "bad" })).status, 422);
    assert.equal(
      (
        await t.call(c.beginNotionConnection.path, {
          id: crypto.randomUUID(),
          padding: "x".repeat(2048),
        })
      ).status,
      413,
    );
    assert.equal(
      (
        await t.request(c.beginNotionConnection.path, {
          cookie: t.cookie,
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "id=fake",
        })
      ).status,
      415,
    );
    assert.equal(t.factories(), 0);
    assert.equal(t.exchanges(), 0);
    const db = createDb(t.env.DB);
    const me = (await (await t.call("/api/me")).json()) as { user: { id: string } };
    await db.update(member).set({ role: "member" }).where(eq(member.userId, me.user.id));
    assert.equal(
      (await t.call(c.beginNotionConnection.path, { id: crypto.randomUUID() })).status,
      403,
    );
    assert.equal(t.factories(), 0);
  } finally {
    await t.dispose();
  }
});

test("unconfigured Notion leaves mail available and recovery blocks all new routes before factories", async () => {
  const unconfigured = await createTestApp();
  try {
    const signed = await unconfigured.signUp("notion.none@example.test", "None");
    const cookie = await unconfigured.verifyEmail("notion.none@example.test", signed.cookie);
    const response = await unconfigured.request(c.getNotionSettings.path, { cookie });
    assert.equal(response.status, 200);
    assert.equal(c.getNotionSettings.response.parse(await response.json()).available, false);
    assert.equal(
      (
        await unconfigured.request(c.beginNotionConnection.path, {
          cookie,
          method: "POST",
          body: JSON.stringify({ id: crypto.randomUUID() }),
        })
      ).status,
      503,
    );
    assert.equal((await unconfigured.request("/api/mail", { cookie })).status, 200);
  } finally {
    await unconfigured.dispose();
  }
  const t = await setup();
  try {
    const begin = await t.begin();
    const before = t.factories();
    t.env.SERVICE_MODE = "recovery";
    assert.equal((await t.call(c.getNotionSettings.path)).status, 503);
    assert.equal(
      (
        await t.call(c.completeNotionConnection.path, {
          id: begin.id,
          state: begin.state,
          code: "code",
        })
      ).status,
      503,
    );
    assert.equal(
      (await t.request(`/api/notion/callback?state=${begin.state}&code=code`)).status,
      503,
    );
    assert.equal(t.factories(), before);
    assert.equal(t.exchanges(), 0);
    const [state] = await createDb(t.env.DB)
      .select()
      .from(notionOAuthState)
      .where(eq(notionOAuthState.id, begin.id));
    assert.equal(state?.state, "pending");
  } finally {
    await t.dispose();
  }
});
