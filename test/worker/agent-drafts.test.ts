import assert from "node:assert/strict";
import { draftExpected } from "../support/draft.ts";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { createAuth } from "../../src/worker/auth.ts";
import {
  agentDraftOperation,
  mail,
  member,
  oauthClient,
  oauthConsent,
} from "../../src/worker/db/schema/index.ts";
import {
  AGENT_DRAFT_INTENT_RETENTION_MS,
  expireAgentDraftIntents,
} from "../../src/worker/agent-drafts.ts";
import { agentDraftReceipt } from "../../src/core/contracts/agents.ts";

type Fixture = Awaited<ReturnType<typeof createTestApp>>;
async function fixture() {
  const t = await createTestApp();
  const a = await t.signUp("draft-stage@example.test", "Draft Owner");
  const boxes = (await (await t.request("/api/mailboxes", { cookie: a.cookie })).json()) as {
    mailboxes: { id: string }[];
  };
  const me = (await (await t.request("/api/me", { cookie: a.cookie })).json()) as {
    user: { id: string };
  };
  const db = createDb(t.env.DB);
  const [membership] = await db.select().from(member).where(eq(member.userId, me.user.id));
  assert.ok(membership);
  const input = {
    requestId: crypto.randomUUID(),
    mailboxId: boxes.mailboxes[0]!.id,
    to: "recipient@example.test",
    cc: "copy@example.test",
    bcc: "hidden@example.test",
    subject: "Agent proposal",
    text: "Proposed content",
  };
  const stage = (body: unknown = input) =>
    t.request("/api/agent/drafts", {
      cookie: a.cookie,
      method: "POST",
      body: JSON.stringify(body),
    });
  const lookup = (requestId = input.requestId) =>
    t.request(`/api/agent/draft-operations/${requestId}`, { cookie: a.cookie });
  return { t, a, db, membership, input, stage, lookup };
}
async function receipt(response: Response) {
  assert.equal(response.status, 200);
  const data = (await response.json()) as { operation: unknown };
  assert.deepEqual(Object.keys(data), ["operation"]);
  return agentDraftReceipt.parse(data.operation);
}
async function census(t: Fixture) {
  const values = await Promise.all(
    ["mail", "agent_draft_operation", "mail_attachment", "mail_send_attempt"].map(async (table) => {
      const row = await t.env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<{
        n: number;
      }>();
      return row!.n;
    }),
  );
  return values;
}
/** Real D1 statements/transactions remain intact; inject only at operation publication. */
function operationBatch(db: D1Database, before?: () => Promise<void>, after?: () => Promise<void>) {
  const sql = new WeakMap<object, string>(),
    raw = new WeakMap<object, D1PreparedStatement>();
  let used = false;
  function wrap(value: D1PreparedStatement, query: string): D1PreparedStatement {
    const proxy = new Proxy(value, {
      get(target, key) {
        if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args), query);
        const found: unknown = Reflect.get(target, key);
        return typeof found === "function" ? found.bind(target) : found;
      },
    });
    sql.set(proxy, query);
    raw.set(proxy, value);
    return proxy;
  }
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (query: string) => wrap(target.prepare(query), query);
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          const match =
            !used &&
            statements.some((statement) =>
              /insert into ["`]?agent_draft_operation/i.test(sql.get(statement) ?? ""),
            );
          if (match) {
            used = true;
            await before?.();
          }
          const value = await target.batch(
            statements.map((statement) => raw.get(statement) ?? statement),
          );
          if (match) await after?.();
          return value;
        };
      const found: unknown = Reflect.get(target, key);
      return typeof found === "function" ? found.bind(target) : found;
    },
  });
}

test("agent staging deduplicates exact concurrent intent and preserves later edits/deletion", async (ctx) => {
  const f = await fixture();
  ctx.after(f.t.dispose);
  const initial = await census(f.t);
  const [a, b] = await Promise.all([f.stage(), f.stage()]);
  const first = await receipt(a),
    second = await receipt(b);
  assert.deepEqual(first, second);
  assert.equal(first.appliedRevision, 0);
  assert.equal(first.available, true);
  assert.deepEqual(await census(f.t), [initial[0]! + 1, 1, initial[2], initial[3]]);
  assert.ok(!JSON.stringify(first).includes(f.input.text));
  const read = (await (
    await f.t.request(`/api/mail/${first.id}`, { cookie: f.a.cookie })
  ).json()) as { message: { cc: string; bcc: string } };
  assert.equal(read.message.cc, f.input.cc);
  assert.equal(read.message.bcc, f.input.bcc);
  assert.equal((await f.stage({ ...f.input, text: "Different choices" })).status, 409);
  const { requestId: _requestId, ...human } = f.input;
  assert.equal(
    (
      await f.t.request(`/api/mail/drafts/${first.id}`, {
        cookie: f.a.cookie,
        method: "PUT",
        body: JSON.stringify({
          ...human,
          text: "Newer human changes",
          expected: await draftExpected(f.t, first.id),
        }),
      })
    ).status,
    200,
  );
  assert.deepEqual(await receipt(await f.stage()), first);
  const editId = crypto.randomUUID();
  const edit = (expectedRevision: number, text = "Reviewed revision") =>
    f.t.request(`/api/agent/drafts/${first.id}`, {
      cookie: f.a.cookie,
      method: "PUT",
      body: JSON.stringify({ ...f.input, requestId: editId, expectedRevision, text }),
    });
  assert.equal((await edit(0)).status, 409);
  const changed = await receipt(await edit(1));
  assert.equal(changed.appliedRevision, 2);
  assert.deepEqual(await receipt(await edit(1)), changed);
  assert.equal((await edit(1, "Changed intent")).status, 409);
  const [saved] = await f.db.select().from(mail).where(eq(mail.id, first.id));
  assert.equal(saved!.text, "Reviewed revision");
  assert.equal(saved!.sendRevision, 2);
  await f.db.delete(mail).where(eq(mail.id, first.id));
  const deleted = await receipt(await f.stage());
  assert.equal(deleted.id, first.id);
  assert.equal(deleted.available, false);
  assert.deepEqual(await receipt(await f.lookup()), deleted);
  assert.equal((await f.db.select().from(mail).where(eq(mail.id, first.id))).length, 0);
  assert.notEqual(
    (await receipt(await f.stage({ ...f.input, requestId: crypto.randomUUID() }))).id,
    first.id,
  );
  assert.equal(f.t.outbox.filter((item) => item.template === "user-message").length, 0);
});

test("agent staging recovers committed lost results without inventing a new intent", async (ctx) => {
  const f = await fixture();
  ctx.after(f.t.dispose);
  const original = f.t.env.DB;
  f.t.env.DB = operationBatch(original, undefined, async () => {
    throw new Error("synthetic committed result lost");
  });
  assert.equal((await f.stage()).status, 500);
  f.t.env.DB = original;
  const committed = await receipt(await f.lookup());
  assert.deepEqual(await receipt(await f.stage()), committed);
  const before = await census(f.t);
  const next = { ...f.input, requestId: crypto.randomUUID() };
  f.t.env.DB = operationBatch(original, async () => {
    throw new Error("synthetic precommit storage failure");
  });
  assert.equal((await f.stage(next)).status, 500);
  f.t.env.DB = original;
  assert.equal((await f.lookup(next.requestId)).status, 404);
  assert.deepEqual(await census(f.t), before);
  assert.equal(f.t.outbox.filter((item) => item.template === "user-message").length, 0);
});

test("agent final conditional edit preserves a concurrently committed human change", async (ctx) => {
  const f = await fixture();
  ctx.after(f.t.dispose);
  const staged = await receipt(await f.stage()),
    original = f.t.env.DB;
  const before = await census(f.t);
  f.t.env.DB = operationBatch(original, async () => {
    const { requestId: _requestId, ...human } = f.input;
    const changed = await f.t.request(`/api/mail/drafts/${staged.id}`, {
      cookie: f.a.cookie,
      method: "PUT",
      body: JSON.stringify({
        ...human,
        text: "Concurrent human edit",
        bcc: "human-hidden@example.test",
        expected: await draftExpected(f.t, staged.id),
      }),
    });
    assert.equal(changed.status, 200);
  });
  const failed = await f.t.request(`/api/agent/drafts/${staged.id}`, {
    cookie: f.a.cookie,
    method: "PUT",
    body: JSON.stringify({
      ...f.input,
      requestId: crypto.randomUUID(),
      expectedRevision: 0,
      text: "Stale agent edit",
    }),
  });
  f.t.env.DB = original;
  assert.equal(failed.status, 409);
  const [saved] = await f.db.select().from(mail).where(eq(mail.id, staged.id));
  assert.equal(saved!.text, "Concurrent human edit");
  assert.equal(saved!.bcc, "human-hidden@example.test");
  assert.equal(saved!.sendRevision, 1);
  assert.deepEqual(await census(f.t), before);
});

async function oauth(f: Awaited<ReturnType<typeof fixture>>, clientId = "staging-draft-client") {
  const auth = createAuth(f.db, {
    appName: "senlo",
    baseURL: "https://app.test",
    secret: f.t.env.BETTER_AUTH_SECRET,
  });
  const session = await auth.api.getSession({
    headers: new Headers({ cookie: f.a.cookie }),
    query: { disableCookieCache: true },
  });
  assert.ok(session);
  const grantId = crypto.randomUUID(),
    now = new Date();
  await f.db.insert(oauthClient).values({
    id: crypto.randomUUID(),
    clientId,
    name: "Draft agent",
    redirectUris: ["https://client.example.test/callback"],
    disabled: false,
  });
  const grant = {
    id: grantId,
    clientId,
    userId: session.user.id,
    scopes: ["mail:draft", "mail:manage"],
    createdAt: now,
    updatedAt: now,
  };
  await f.db.insert(oauthConsent).values(grant);
  const token = (scope: string) =>
    auth.api.signJWT({
      body: {
        payload: {
          sub: session.user.id,
          scope,
          client_id: clientId,
          "https://senlo.me/consent": grantId,
          "https://senlo.me/session": session.session.id,
          iat: Math.floor(Date.now() / 1000),
        },
        overrideOptions: {
          jwt: {
            issuer: "https://app.test/api/auth",
            audience: "https://app.test/api/mcp",
            expirationTime: "10m",
          },
        },
      },
    });
  const jwt = (await token("mail:draft mail:manage")).token;
  const call = (name: string, args: unknown, bearer = jwt, method = "tools/call") =>
    f.t.request("/api/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: method === "tools/call" ? { name, arguments: args } : {},
      }),
    });
  return { call, token, grant, clientId };
}
async function rpc(response: Response) {
  const text = await response.text();
  return JSON.parse(text.match(/^data: (.+)$/m)?.[1] || text) as {
    result?: {
      isError?: boolean;
      tools?: { name: string }[];
      structuredContent?: { operation: unknown };
    };
  };
}

test("MCP operation publication rechecks removed membership/consent and never adds send/file writes", async (ctx) => {
  const f = await fixture();
  ctx.after(f.t.dispose);
  const o = await oauth(f),
    originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://app.test/api/auth/jwks")
      throw new Error("The MCP route fetched its own key set over HTTP.");
    return originalFetch(input, init);
  };
  ctx.after(() => {
    globalThis.fetch = originalFetch;
  });
  const tools = (await rpc(await o.call("", {}, undefined, "tools/list"))).result!.tools!;
  assert.ok(tools.some((item) => item.name === "get_draft_operation"));
  assert.ok(tools.every((item) => !/send|upload|attach_file|remove_file/.test(item.name)));
  const args = { ...f.input, organizationId: f.membership.organizationId };
  const response = await o.call("create_draft", args);
  assert.equal(response.status, 200);
  const first = agentDraftReceipt.parse((await rpc(response)).result!.structuredContent!.operation);
  assert.equal(first.available, true);
  // WebMCP and another OAuth client cannot recover this client's operation.
  const differentClient = await oauth(f, "other-staging-draft-client");
  assert.ok(
    (
      await rpc(
        await differentClient.call("get_draft_operation", {
          organizationId: f.membership.organizationId,
          requestId: f.input.requestId,
        }),
      )
    ).result?.isError,
  );
  assert.equal((await f.lookup()).status, 404);
  const manageOnly = (await o.token("mail:manage")).token;
  assert.ok(
    (
      await rpc(
        await o.call(
          "get_draft_operation",
          { organizationId: f.membership.organizationId, requestId: f.input.requestId },
          manageOnly,
        ),
      )
    ).result?.isError,
  );
  const other = await f.t.signUp("draft-other-owner@example.test");
  assert.equal(
    (
      await f.t.request(`/api/agent/draft-operations/${f.input.requestId}`, {
        cookie: other.cookie,
      })
    ).status,
    404,
  );
  const before = await census(f.t),
    original = f.t.env.DB;
  for (const revoke of ["grant", "membership"] as const) {
    f.t.env.DB = operationBatch(original, async () => {
      if (revoke === "grant")
        await f.db.delete(oauthConsent).where(eq(oauthConsent.id, o.grant.id));
      else
        await f.db
          .delete(member)
          .where(
            and(
              eq(member.userId, f.membership.userId),
              eq(member.organizationId, f.membership.organizationId),
            ),
          );
    });
    const failed = await o.call("create_draft", { ...args, requestId: crypto.randomUUID() });
    f.t.env.DB = original;
    assert.ok((await rpc(failed)).result?.isError);
    assert.deepEqual(await census(f.t), before);
    if (revoke === "grant") await f.db.insert(oauthConsent).values(o.grant);
    else await f.db.insert(member).values(f.membership);
  }
  const noCookieSend = await f.t.request(`/api/mail/${first.id}/send`, {
    method: "POST",
    headers: { authorization: `Bearer ${(await o.token("mail:draft mail:manage")).token}` },
    body: JSON.stringify({ intentId: crypto.randomUUID(), revision: 0 }),
  });
  assert.equal(noCookieSend.status, 401);
  assert.deepEqual(await census(f.t), before);
  assert.equal(f.t.outbox.filter((item) => item.template === "user-message").length, 0);
});

test("agent draft APIs fail closed for hosted bootstrap and missing request identity", async (ctx) => {
  const f = await fixture();
  ctx.after(f.t.dispose);
  const { requestId: _requestId, ...body } = f.input,
    before = await census(f.t);
  assert.equal((await f.stage(body)).status, 422);
  assert.deepEqual(await census(f.t), before);
  const t = await createTestApp({
    APP_ENV: "staging",
    WORKSPACE_OWNER_EMAIL: "draft-bootstrap@example.test",
  });
  ctx.after(t.dispose);
  await t.env.DB.prepare(
    "INSERT INTO account_security_environment(id,generation) VALUES('primary',?)",
  )
    .bind(t.env.AUTH_SECURITY_GENERATION)
    .run();
  const a = await t.signUp("draft-bootstrap@example.test");
  const cookie = await t.verifyEmail("draft-bootstrap@example.test", a.cookie);
  const initial = await census(t);
  const denied = await t.request("/api/agent/drafts", {
    cookie,
    method: "POST",
    body: JSON.stringify(f.input),
  });
  // Unenrolled hosted accounts are no longer held for setup (ADR 0171); a
  // mailbox from another workspace is still refused without any write, and the
  // refused request leaves no operation to find.
  assert.equal(denied.status, 404);
  assert.deepEqual(await census(t), initial);
  assert.equal(
    (await t.request(`/api/agent/draft-operations/${f.input.requestId}`, { cookie })).status,
    404,
  );
});

test("MCP unknown draft storage outcomes disclose no internal error and recover exact identity", async (ctx) => {
  const f = await fixture();
  ctx.after(f.t.dispose);
  const o = await oauth(f),
    originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "https://app.test/api/auth/jwks")
      throw new Error("The MCP route fetched its own key set over HTTP.");
    return originalFetch(input, init);
  };
  ctx.after(() => {
    globalThis.fetch = originalFetch;
  });
  const original = f.t.env.DB;
  const sentinel = "SYNTHETIC-PRIVATE-STORAGE-DETAIL-DO-NOT-EXPOSE";
  const failure = async () => {
    throw new Error(sentinel);
  };
  for (const committed of [false, true]) {
    const args = {
      ...f.input,
      organizationId: f.membership.organizationId,
      requestId: crypto.randomUUID(),
    };
    const before = await census(f.t);
    f.t.env.DB = operationBatch(
      original,
      committed ? undefined : failure,
      committed ? failure : undefined,
    );
    const response = await o.call("create_draft", args);
    f.t.env.DB = original;
    const text = await response.text();
    assert.ok(!text.includes(sentinel));
    assert.match(text, /unconfirmed/);
    assert.match(text, /get_draft_operation/);
    const recovered = await rpc(
      await o.call("get_draft_operation", {
        organizationId: args.organizationId,
        requestId: args.requestId,
      }),
    );
    if (committed) {
      const saved = agentDraftReceipt.parse(recovered.result!.structuredContent!.operation);
      const replay = await rpc(await o.call("create_draft", args));
      assert.deepEqual(agentDraftReceipt.parse(replay.result!.structuredContent!.operation), saved);
      assert.deepEqual(await census(f.t), [before[0]! + 1, before[1]! + 1, before[2], before[3]]);
    } else {
      assert.ok(recovered.result?.isError);
      assert.deepEqual(await census(f.t), before);
    }
    assert.ok(!JSON.stringify(f.t.logs).includes(sentinel));
  }
  assert.equal(f.t.outbox.filter((item) => item.template === "user-message").length, 0);
});

test("conflicting concurrent create intents and same-revision edits have one durable winner", async (ctx) => {
  const f = await fixture();
  ctx.after(f.t.dispose);
  const initial = await census(f.t);
  const choices = ["First proposed body", "Second proposed body"];
  const created = await Promise.all(choices.map((text) => f.stage({ ...f.input, text })));
  assert.deepEqual(created.map((response) => response.status).sort(), [200, 409]);
  const winnerIndex = created.findIndex((response) => response.status === 200);
  const saved = await receipt(created[winnerIndex]!);
  let [current] = await f.db.select().from(mail).where(eq(mail.id, saved.id));
  assert.equal(current!.text, choices[winnerIndex]);
  assert.deepEqual(await census(f.t), [initial[0]! + 1, 1, initial[2], initial[3]]);
  const edits = ["First replacement", "Second replacement"];
  const responses = await Promise.all(
    edits.map((text) =>
      f.t.request(`/api/agent/drafts/${saved.id}`, {
        cookie: f.a.cookie,
        method: "PUT",
        body: JSON.stringify({
          ...f.input,
          requestId: crypto.randomUUID(),
          expectedRevision: 0,
          text,
        }),
      }),
    ),
  );
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  const winningEdit = responses.findIndex((response) => response.status === 200);
  const applied = await receipt(responses[winningEdit]!);
  assert.equal(applied.appliedRevision, 1);
  [current] = await f.db.select().from(mail).where(eq(mail.id, saved.id));
  assert.equal(current!.text, edits[winningEdit]);
  assert.equal(current!.sendRevision, 1);
  assert.deepEqual(await census(f.t), [initial[0]! + 1, 2, initial[2], initial[3]]);
  assert.equal(f.t.outbox.filter((item) => item.template === "user-message").length, 0);
});

test("expired draft intents keep a content-free retry fence: exact retries recover, new choices conflict", async (ctx) => {
  const f = await fixture();
  ctx.after(f.t.dispose);
  const first = await receipt(await f.stage());
  // Inside the retention window nothing changes.
  assert.equal(await expireAgentDraftIntents(f.t.env), 0);
  const later = Date.now() + AGENT_DRAFT_INTENT_RETENTION_MS + 60_000;
  assert.equal(await expireAgentDraftIntents(f.t.env, later), 1);
  const [row] = await f.db.select().from(agentDraftOperation);
  assert.match(row!.intent, /^expired-v1:[a-f0-9]{64}$/);
  for (const value of [f.input.to, f.input.cc, f.input.bcc, f.input.subject, f.input.text])
    assert.ok(!row!.intent.includes(value));
  assert.equal(await expireAgentDraftIntents(f.t.env, later), 0);
  const before = await census(f.t);
  assert.deepEqual(await receipt(await f.stage()), first);
  assert.equal((await f.stage({ ...f.input, text: "Different choices" })).status, 409);
  assert.deepEqual(await receipt(await f.lookup()), first);
  assert.deepEqual(await census(f.t), before);
});

test("agent drafts carry the mailbox signature and logo unless already signed", async (ctx) => {
  const f = await fixture();
  ctx.after(f.t.dispose);
  const signature = "Alex\nReSynapse";
  const signatureLogoUrl = "https://images.example.test/logo.png";
  const settings = await f.t.request(`/api/mailbox-settings/${f.input.mailboxId}/signature`, {
    cookie: f.a.cookie,
    method: "PUT",
    body: JSON.stringify({ signature, signatureLogoUrl }),
  });
  assert.equal(settings.status, 200);
  const stored = async (id: string) => (await f.db.select().from(mail).where(eq(mail.id, id)))[0]!;
  const signed = `Proposed content\n\n-- \n${signature}`;

  const created = await receipt(await f.stage());
  assert.equal((await stored(created.id)).text, signed);
  assert.equal((await stored(created.id)).signatureLogoUrl, signatureLogoUrl);
  // A retry with the same request ID still matches the agent's own text.
  assert.deepEqual(await receipt(await f.stage()), created);

  const edit = (id: string, expectedRevision: number, text: string) =>
    f.t.request(`/api/agent/drafts/${id}`, {
      cookie: f.a.cookie,
      method: "PUT",
      body: JSON.stringify({ ...f.input, requestId: crypto.randomUUID(), expectedRevision, text }),
    });
  // A rewrite without the signature gets it back; an untouched one keeps its logo.
  await receipt(await edit(created.id, 0, "Rewritten"));
  assert.equal((await stored(created.id)).text, `Rewritten\n\n-- \n${signature}`);
  await receipt(await edit(created.id, 1, `Again\n\n-- \n${signature}`));
  assert.equal((await stored(created.id)).text, `Again\n\n-- \n${signature}`);
  assert.equal((await stored(created.id)).signatureLogoUrl, signatureLogoUrl);

  // Text the agent signed itself is stored as sent, without the logo.
  const own = await receipt(
    await f.stage({ ...f.input, requestId: crypto.randomUUID(), text: "Hi\n-- \nAgent" }),
  );
  assert.equal((await stored(own.id)).text, "Hi\n-- \nAgent");
  assert.equal((await stored(own.id)).signatureLogoUrl, null);
  // An unsigned draft stays unsigned when an agent edits it.
  await receipt(await edit(own.id, 0, "No signature here"));
  assert.equal((await stored(own.id)).text, "No signature here");
});
