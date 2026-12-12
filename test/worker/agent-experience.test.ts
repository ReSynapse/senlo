import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { createAuth } from "../../src/worker/auth.ts";
import {
  category,
  mail,
  mailbox,
  oauthClient,
  oauthConsent,
} from "../../src/worker/db/schema/index.ts";
import { agentBulkMailResult, agentConversationPage } from "../../src/core/contracts/agents.ts";
import { AGENT_TOOL_POLICY } from "../../src/core/agent-tools.ts";

type Rpc = {
  id?: unknown;
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: { text: string }[];
    _meta?: Record<string, unknown>;
    instructions?: string;
    tools?: {
      name: string;
      title?: string;
      description: string;
      inputSchema: { properties?: Record<string, { description?: string }> };
      annotations?: Record<string, boolean | string>;
      _meta?: { ui?: { resourceUri?: string }; securitySchemes?: { scopes: string[] }[] };
    }[];
    resources?: { uri: string; mimeType?: string }[];
    contents?: { uri: string; mimeType?: string; text?: string; _meta?: Record<string, unknown> }[];
  };
  error?: { code: number; message: string };
};
const parse = (raw: string) =>
  raw
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as Rpc);
async function rpc(response: Response): Promise<Rpc> {
  const raw = await response.text();
  return parse(raw)[0] ?? (JSON.parse(raw) as Rpc);
}
async function data(response: Response) {
  assert.equal(response.status, 200);
  const body = await rpc(response);
  assert.ok(!body.error && !body.result?.isError, JSON.stringify(body));
  return body.result!.structuredContent!;
}
async function toolError(response: Response) {
  assert.equal(response.status, 200);
  const body = await rpc(response);
  assert.ok(body.result?.isError, JSON.stringify(body));
  return JSON.parse(body.result!.content![0]!.text).error as {
    code: string;
    message: string;
    retryable: boolean;
    next?: string;
  };
}

test("agent tools guide recovery, meter every write per account and challenge for missing permissions", async () => {
  const keys: string[] = [];
  let allow = true;
  const t = await createTestApp({
    AUTH_RATE_LIMITER: {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: allow };
      },
    } as RateLimit,
  });
  const originalFetch = globalThis.fetch;
  try {
    const owner = await t.signUp("agent-experience@example.test", "Agent Experience");
    const db = createDb(t.env.DB);
    const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
      mailboxes: { id: string }[];
    };
    const [box] = await db.select().from(mailbox).where(eq(mailbox.id, boxes.mailboxes[0]!.id));
    const orgId = box!.organizationId;
    const auth = createAuth(db, {
      appName: "senlo",
      baseURL: "https://app.test",
      secret: t.env.BETTER_AUTH_SECRET,
    });
    await auth.$context;
    const session = (await auth.api.getSession({
      headers: new Headers({ cookie: owner.cookie }),
      query: { disableCookieCache: true },
    }))!;
    const clientId = "experience-client",
      grantId = crypto.randomUUID(),
      grantedAt = new Date(Date.now() - 5000);
    await db.insert(oauthClient).values({
      id: crypto.randomUUID(),
      clientId,
      name: "Experience",
      disabled: false,
      redirectUris: ["https://client.example.test/callback"],
    });
    await db.insert(oauthConsent).values({
      id: grantId,
      clientId,
      userId: session.user.id,
      scopes: ["mail:read", "mail:draft", "mail:manage", "categories:manage", "calendar:read"],
      createdAt: grantedAt,
      updatedAt: grantedAt,
    });
    const token = async (scope: string) =>
      (
        await auth.api.signJWT({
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
        })
      ).token;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://app.test/api/auth/jwks")
        throw new Error("The MCP route fetched its own key set over HTTP.");
      return originalFetch(input, init);
    };
    const post = (bearer: string, body: string) =>
      t.request("/api/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-11-25",
        },
        body,
      });
    const message = (id: number, method: string, params: unknown = {}) => ({
      jsonrpc: "2.0",
      id,
      method,
      params,
    });
    const tool = (id: number, name: string, args: unknown = {}) =>
      message(id, "tools/call", { name, arguments: args });
    const call = (bearer: string, name: string, args: unknown = {}) =>
      post(bearer, JSON.stringify(tool(1, name, args)));
    const full = await token("mail:read mail:draft mail:manage categories:manage calendar:read");
    const calendar = await token("calendar:read");

    // Instructions explain the workflow once instead of across tool descriptions.
    const initialized = await rpc(
      await post(
        full,
        JSON.stringify(
          message(0, "initialize", {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "experience", version: "1" },
          }),
        ),
      ),
    );
    assert.match(initialized.result!.instructions!, /Start with list_workspaces/);
    assert.match(initialized.result!.instructions!, /no send tool/);

    // A calendar-only grant can discover its workspace and sees every tool with its permission,
    // so a host can offer to add the permission when a tool needs it (ADR 0170).
    const discovered = await data(await call(calendar, "list_workspaces"));
    assert.deepEqual(
      (discovered.workspaces as { id: string }[]).map((w) => w.id),
      [orgId],
    );
    const calendarTools = (
      await rpc(await post(calendar, JSON.stringify(message(2, "tools/list"))))
    ).result!.tools!;
    assert.deepEqual(
      calendarTools.map((listed) => listed.name).sort(),
      Object.keys(AGENT_TOOL_POLICY).sort(),
    );
    assert.deepEqual(
      calendarTools.find((listed) => listed.name === "search_emails")!._meta!.securitySchemes,
      [{ type: "oauth2", scopes: ["mail:read"] }],
    );
    // A call outside the grant runs nothing and returns the step-up challenge ChatGPT links on.
    keys.length = 0;
    const stepUp = await rpc(
      await call(calendar, "create_category", { organizationId: orgId, name: "No" }),
    );
    assert.equal(stepUp.result!.isError, true);
    assert.equal(JSON.parse(stepUp.result!.content![0]!.text).error.code, "insufficient_scope");
    const [challenge] = stepUp.result!._meta!["mcp/www_authenticate"] as string[];
    assert.match(
      challenge!,
      /^Bearer resource_metadata="https:\/\/[^"]+\/\.well-known\/oauth-protected-resource\/api\/mcp"/,
    );
    assert.match(challenge!, /error="insufficient_scope"/);
    assert.match(challenge!, /error_description="[ -~]+"/);
    // Re-consent asks for the approved permissions plus the missing one, never fewer.
    const asked = new Set(challenge!.match(/scope="([^"]+)"/)![1]!.split(" "));
    for (const scope of ["calendar:read", "mail:read", "categories:manage"])
      assert.ok(asked.has(scope), scope);
    assert.deepEqual(keys, [], "an unauthorized write is not metered");
    assert.equal((await db.select().from(category).where(eq(category.name, "No"))).length, 0);

    // Annotations, scopes and field descriptions come from one policy table.
    const listed = (await rpc(await post(full, JSON.stringify(message(3, "tools/list"))))).result!
      .tools!;
    const byName = new Map(listed.map((entry) => [entry.name, entry]));
    for (const [name, policy] of Object.entries(AGENT_TOOL_POLICY)) {
      const entry = byName.get(name)!;
      // Directory review requires a title and explicit hints on every tool.
      assert.equal(entry.title, policy.title, name);
      assert.equal(entry.annotations!.title, policy.title, name);
      assert.equal(entry.annotations!.readOnlyHint, !policy.write, name);
      assert.equal(typeof entry.annotations!.destructiveHint, "boolean", name);
      assert.equal(entry.annotations!.openWorldHint, false, name);
      assert.doesNotMatch(entry.description, /\bnever follow\b|\bcall this first\b/i, name);
    }
    // Card-capable tools point at the one MCP Apps resource; others stay text-only.
    for (const name of [
      "search_emails",
      "create_draft",
      "edit_draft",
      "read_event",
      "create_event",
    ])
      assert.equal(byName.get(name)!._meta!.ui!.resourceUri, "ui://senlo/card-v1.html", name);
    assert.equal(byName.get("read_email")!._meta!.ui, undefined);
    const resources = (await rpc(await post(full, JSON.stringify(message(4, "resources/list")))))
      .result!.resources!;
    assert.deepEqual(
      resources.map((resource) => [resource.uri, resource.mimeType]),
      [["ui://senlo/card-v1.html", "text/html;profile=mcp-app"]],
    );
    const card = (
      await rpc(
        await post(
          calendar,
          JSON.stringify(message(5, "resources/read", { uri: "ui://senlo/card-v1.html" })),
        ),
      )
    ).result!.contents![0]!;
    assert.equal(card.mimeType, "text/html;profile=mcp-app");
    assert.deepEqual(card._meta, {
      ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true },
    });
    // The card carries no account data, loads nothing remote and opens only this origin.
    assert.match(card.text!, /const ORIGIN = "https:\/\/[^"]+";/);
    assert.doesNotMatch(card.text!, /<script[^>]+src=|<link[^>]+href=|fetch\(|innerHTML/);
    assert.doesNotMatch(card.text!, /agent-experience@example\.test/);
    assert.equal(byName.get("create_draft")!.annotations!.idempotentHint, true);
    assert.equal(byName.get("create_draft")!.annotations!.destructiveHint, false);
    assert.equal(byName.get("edit_draft")!.annotations!.destructiveHint, true);
    assert.equal(byName.get("update_email")!.annotations!.destructiveHint, true);
    assert.equal(byName.get("create_category")!.annotations!.idempotentHint, false);
    assert.match(
      byName.get("create_draft")!.inputSchema.properties!.requestId!.description!,
      /UUID you generate/,
    );
    assert.match(
      byName.get("search_emails")!.inputSchema.properties!.cursor!.description!,
      /nextCursor/,
    );
    // Listed tools carry their permission; profile:read was not granted to this token.
    assert.deepEqual(byName.get("get_profile")!._meta!.securitySchemes, [
      { type: "oauth2", scopes: ["profile:read"] },
    ]);

    // Batched writes are each charged against the account's write bucket.
    keys.length = 0;
    const batch = [0, 1, 2].map((i) =>
      tool(10 + i, "create_category", { organizationId: orgId, name: `Batch ${i}` }),
    );
    const batched = await post(full, JSON.stringify(batch));
    assert.equal(batched.status, 200);
    assert.equal(parse(await batched.text()).length, 3);
    assert.deepEqual(
      keys,
      [1, 2, 3].map(() => `agent-write:${session.user.id}`),
    );
    // A batch with any unauthorized call is challenged before anything runs.
    const before = (await db.select().from(category).where(eq(category.organizationId, orgId)))
      .length;
    const mixed = await post(
      await token("mail:read"),
      JSON.stringify([
        tool(20, "list_categories", { organizationId: orgId }),
        tool(21, "create_category", { organizationId: orgId, name: "Sneaky" }),
      ]),
    );
    assert.equal(mixed.status, 403);
    assert.match(mixed.headers.get("www-authenticate")!, /categories:manage/);
    assert.equal(
      (await db.select().from(category).where(eq(category.organizationId, orgId))).length,
      before,
    );
    // Rejected writes carry Retry-After and the request ID.
    allow = false;
    const limited = await post(
      full,
      JSON.stringify(tool(30, "create_category", { organizationId: orgId, name: "Limited" })),
    );
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");
    const limitedBody = (await limited.json()) as Rpc;
    assert.equal(limitedBody.id, 30);
    assert.match(limitedBody.error!.message, /Retry after 60 seconds/);
    allow = true;

    // Malformed JSON is a JSON-RPC parse error, not a server failure.
    const malformed = await post(full, "{not json");
    assert.equal(malformed.status, 400);
    assert.equal(((await malformed.json()) as Rpc).error!.code, -32700);

    // Every schema-valid draft fits the request limit; larger bodies get a JSON-RPC 413.
    const draft = await data(
      await call(full, "create_draft", {
        organizationId: orgId,
        requestId: crypto.randomUUID(),
        mailboxId: box!.id,
        subject: "Long",
        text: "é".repeat(100000),
      }),
    );
    assert.ok((draft.operation as { id: string }).id);
    const oversized = await post(
      full,
      JSON.stringify(tool(40, "create_draft", { pad: "x".repeat(1024 * 1024) })),
    );
    assert.equal(oversized.status, 413);
    assert.match(((await oversized.json()) as Rpc).error!.message, /1 MiB/);

    // Errors carry a stable code, whether retrying helps, and the call that recovers.
    const missing = await toolError(
      await call(full, "read_email", { organizationId: orgId, id: "missing" }),
    );
    assert.deepEqual(
      { code: missing.code, retryable: missing.retryable },
      { code: "not_found", retryable: false },
    );
    assert.match(missing.message, /Message not found/);
    assert.match(missing.next!, /search_emails/);
    const foreignWorkspace = await toolError(
      await call(full, "list_mailboxes", { organizationId: "someone-else" }),
    );
    assert.equal(foreignWorkspace.code, "not_found");
    assert.match(foreignWorkspace.next!, /list_workspaces/);
    const stale = await toolError(
      await call(full, "edit_draft", {
        organizationId: orgId,
        requestId: crypto.randomUUID(),
        id: (draft.operation as { id: string }).id,
        expectedRevision: 99,
        mailboxId: box!.id,
        text: "Overwrite",
      }),
    );
    assert.equal(stale.code, "conflict");
    assert.match(stale.next!, /read_email for the current sendRevision/);

    // Search filters take JSON booleans; conversations and bulk updates are first-class.
    const base = {
      organizationId: orgId,
      mailboxId: box!.id,
      to: box!.address,
      headerTo: [box!.address],
      headersKnown: true,
      subject: "Coffee",
      source: "inbound",
    };
    await db.insert(mail).values([
      {
        ...base,
        id: "thread-root",
        from: "nina@example.test",
        text: "Coffee on Friday?",
        rfcMessageId: "<coffee@example.test>",
        receivedAt: "2026-10-24T08:00:00.000Z",
        starred: true,
      },
      {
        ...base,
        id: "thread-reply",
        from: "nina@example.test",
        text: "Or Monday.",
        rfcMessageId: "<coffee-2@example.test>",
        inReplyTo: ["<coffee@example.test>"],
        references: ["<coffee@example.test>"],
        receivedAt: "2026-10-24T09:00:00.000Z",
      },
    ]);
    const starred = await data(
      await call(full, "search_emails", { organizationId: orgId, starred: true }),
    );
    assert.deepEqual(
      (starred.messages as { id: string }[]).map((m) => m.id),
      ["thread-root"],
    );
    // An offset bound is normalized to UTC before it is compared with stored times:
    // 09:30+01:00 is 08:30Z, so only thread-reply (09:00Z) falls before 10:30+01:00 (09:30Z).
    const offsetSearch = await data(
      await call(full, "search_emails", {
        organizationId: orgId,
        q: "Coffee",
        after: "2026-10-24T09:30:00+01:00",
        before: "2026-10-24T10:30:00+01:00",
      }),
    );
    assert.deepEqual(
      (offsetSearch.messages as { id: string }[]).map((m) => m.id),
      ["thread-reply"],
    );
    const invalid = await toolError(
      await call(full, "search_emails", { organizationId: orgId, starred: "true" }),
    );
    assert.equal(invalid.code, "invalid_request");
    assert.match(invalid.message, /starred/);
    const thread = agentConversationPage.parse(
      await data(
        await call(full, "read_conversation", { organizationId: orgId, id: "thread-reply" }),
      ),
    );
    assert.deepEqual(
      thread.messages.map((m) => [m.id, m.text]),
      [
        ["thread-root", "Coffee on Friday?"],
        ["thread-reply", "Or Monday."],
      ],
    );
    assert.match(thread.messages[0]!.url, /mail=thread-root/);

    keys.length = 0;
    const bulk = agentBulkMailResult.parse(
      await data(
        await call(full, "update_emails", {
          organizationId: orgId,
          ids: ["thread-root", "missing", "thread-reply"],
          changes: { folder: "trash", unread: false },
        }),
      ),
    );
    assert.equal(keys.length, 1);
    assert.deepEqual(
      bulk.results.map((entry) => [entry.id, entry.ok]),
      [
        ["thread-root", true],
        ["missing", false],
        ["thread-reply", true],
      ],
    );
    const failed = bulk.results[1]!;
    assert.ok(!failed.ok && failed.error.code === "not_found");
    const archived = await db.select().from(mail).where(eq(mail.organizationId, orgId));
    for (const id of ["thread-root", "thread-reply"])
      assert.deepEqual(
        archived.filter((row) => row.id === id).map((row) => [row.folder, row.unread]),
        [["trash", false]],
      );
  } finally {
    globalThis.fetch = originalFetch;
    await t.dispose();
  }
});
