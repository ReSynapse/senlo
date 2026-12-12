import assert from "node:assert/strict";
import { draftExpected } from "../support/draft.ts";
import { test } from "node:test";
import { and, eq, type SQL } from "drizzle-orm";
import { createTestApp, denyAll, allowAll } from "../support/app.ts";
import { createDb, type Database } from "../../src/worker/db/client.ts";
import { createAuth } from "../../src/worker/auth.ts";
import {
  category,
  mail,
  mailbox,
  member,
  oauthClient,
  oauthConsent,
} from "../../src/worker/db/schema/index.ts";
import {
  agentDraftReceipt,
  agentMailMutation,
  linkedMailSchema,
} from "../../src/core/contracts/agents.ts";
import { categorySchema, draftInput } from "../../src/core/contracts/mail.ts";
import { updateMessage, editMessageDraft, classifyMessage } from "../../src/worker/mail-service.ts";
import { assertStepUp } from "../support/mcp-access.ts";

type Rpc = {
  result?: {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: { text: string }[];
  };
  error?: unknown;
};
async function rpc(response: Response): Promise<Rpc> {
  const raw = await response.text();
  return JSON.parse(raw.match(/^data: (.+)$/m)?.[1] || raw) as Rpc;
}
async function data(response: Response) {
  assert.equal(response.status, 200);
  const body = await rpc(response);
  assert.ok(!body.error && !body.result?.isError, JSON.stringify(body));
  return body.result!.structuredContent!;
}

test("agent management requires separate current consent, owned IDs and resolved delivery", async () => {
  const t = await createTestApp(),
    originalFetch = globalThis.fetch;
  try {
    const a = await t.signUp("agent-manage@example.test", "Agent Manager");
    const b = await t.signUp("agent-foreign@example.test", "Other Owner");
    const db = createDb(t.env.DB);
    const ownBoxes = (await (await t.request("/api/mailboxes", { cookie: a.cookie })).json()) as {
      mailboxes: { id: string }[];
    };
    const [ownedBox] = await db
      .select()
      .from(mailbox)
      .where(eq(mailbox.id, ownBoxes.mailboxes[0]!.id));
    await t.request("/api/mailboxes", { cookie: b.cookie });
    const [ownMember] = await db
      .select()
      .from(member)
      .where(eq(member.organizationId, ownedBox!.organizationId));
    const [foreignBox] = await db.select().from(mailbox).where(eq(mailbox.name, "Other Owner"));
    const orgId = ownedBox!.organizationId,
      clientId = "management-client",
      grantId = crypto.randomUUID(),
      now = new Date();
    const auth = createAuth(db, {
      appName: "senlo",
      baseURL: "https://app.test",
      secret: t.env.BETTER_AUTH_SECRET,
    });
    await auth.$context;
    // Even development OAuth grants are bound to a real server-selected session.
    // Keep these scope/ownership fixtures on their existing development policy.
    const currentSession = await auth.api.getSession({
      headers: new Headers({ cookie: a.cookie }),
      query: { disableCookieCache: true },
    });
    assert.ok(currentSession);
    assert.equal(currentSession.user.id, ownMember!.userId);
    await db.insert(oauthClient).values({
      id: crypto.randomUUID(),
      clientId,
      name: "Manager",
      disabled: false,
      redirectUris: ["https://client.example.test/callback"],
    });
    await db.insert(oauthConsent).values({
      id: grantId,
      clientId,
      userId: ownMember!.userId,
      scopes: ["mail:read", "mail:draft"],
      createdAt: now,
      updatedAt: now,
    });
    const token = async (scope: string) =>
      (
        await auth.api.signJWT({
          body: {
            payload: {
              sub: ownMember!.userId,
              scope,
              client_id: clientId,
              "https://senlo.me/consent": grantId,
              "https://senlo.me/session": currentSession.session.id,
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
    const call = (bearer: string, name: string, args: unknown = {}) =>
      t.request("/api/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
    const old = await token("mail:read mail:draft"),
      extra = await token("mail:manage categories:manage");
    for (const [name, scope] of [
      ["update_email", "mail:manage"],
      ["restore_email", "mail:manage"],
      ["classify_email", "mail:manage"],
      ["edit_draft", "mail:manage"],
      ["create_category", "categories:manage"],
      ["edit_category", "categories:manage"],
      ["remove_category", "categories:manage"],
    ]) {
      for (const bearer of [old, extra]) {
        await assertStepUp(await call(bearer, name!), scope!);
      }
    }
    const [privateParent] = await db
      .insert(mail)
      .values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        mailboxId: ownedBox!.id,
        from: "private-parent@example.test",
        to: ownedBox!.address,
        subject: "Private parent",
        text: "Parent body not granted by create-only consent",
        receivedAt: new Date().toISOString(),
        source: "inbound",
        headersKnown: true,
        rfcMessageId: "<private-parent@example.test>",
        references: ["<private-root@example.test>"],
      })
      .returning();
    const createOnly = await data(
      await call(await token("mail:draft"), "create_draft", {
        requestId: crypto.randomUUID(),
        organizationId: orgId,
        mailboxId: ownedBox!.id,
        replyToId: privateParent!.id,
        to: "recipient@example.test",
        cc: "copy@example.test",
        bcc: "hidden@example.test",
        text: "Proposed reply",
      }),
    );
    assert.ok(!JSON.stringify(createOnly).includes("private-parent@example.test"));
    assert.ok(!JSON.stringify(createOnly).includes("private-root@example.test"));
    const createReceipt = agentDraftReceipt.parse(createOnly.operation);
    assert.equal(Object.keys(createOnly).join(), "operation");
    const ownRead = (await (
      await t.request(`/api/mail/${createReceipt.id}`, { cookie: a.cookie })
    ).json()) as { message: { bcc: string } };
    assert.equal(ownRead.message.bcc, "hidden@example.test");
    const createdOperation = agentDraftReceipt.parse(
      (
        await data(
          await call(old, "create_draft", {
            requestId: crypto.randomUUID(),
            organizationId: orgId,
            mailboxId: ownedBox!.id,
            subject: "Partial",
            text: "Private draft content",
          }),
        )
      ).operation,
    );
    const created = linkedMailSchema.parse(
      (
        await data(
          await call(old, "read_email", {
            organizationId: orgId,
            id: createdOperation.id,
          }),
        )
      ).message,
    );
    assert.equal(created.folder, "drafts");
    await db
      .update(oauthConsent)
      .set({ scopes: ["mail:read", "mail:draft", "mail:manage", "categories:manage"] })
      .where(eq(oauthConsent.id, grantId));
    const manage = await token("mail:manage"),
      categories = await token("categories:manage");
    await assertStepUp(
      await call(manage, "read_email", { organizationId: orgId, id: created.id }),
      "mail:read",
    );
    await assertStepUp(
      await call(categories, "update_email", {
        organizationId: orgId,
        id: created.id,
        changes: { starred: true },
      }),
      "mail:manage",
    );
    const cat = categorySchema.parse(
      (
        await data(
          await call(categories, "create_category", {
            organizationId: orgId,
            name: "Planning",
            description: "Planning messages",
            color: "blue",
          }),
        )
      ).category,
    );
    assert.ok(
      (
        await rpc(
          await call(categories, "create_category", { organizationId: orgId, name: "Planning" }),
        )
      ).result?.isError,
    );
    const changed = agentMailMutation.parse(
      (
        await data(
          await call(manage, "update_email", {
            organizationId: orgId,
            id: created.id,
            changes: { categoryId: cat.id, starred: true, unread: true },
          }),
        )
      ).message,
    );
    assert.equal(changed.categoryId, cat.id);
    assert.equal(changed.starred, true);
    assert.ok(!("text" in changed) && !("subject" in changed));
    assert.match(changed.url, /workspace=.*&mail=/);
    const renamed = categorySchema.parse(
      (
        await data(
          await call(categories, "edit_category", {
            organizationId: orgId,
            id: cat.id,
            name: "Projects",
            color: "rose",
          }),
        )
      ).category,
    );
    assert.equal(renamed.id, cat.id);
    const edited = agentDraftReceipt.parse(
      (
        await data(
          await call(manage, "edit_draft", {
            requestId: crypto.randomUUID(),
            expectedRevision: created.sendRevision,
            organizationId: orgId,
            id: created.id,
            mailboxId: ownedBox!.id,
            text: "Revised partial",
          }),
        )
      ).operation,
    );
    assert.equal(edited.appliedRevision, created.sendRevision + 1);
    assert.equal(t.outbox.filter((item) => item.template === "user-message").length, 0);
    assert.equal(
      (
        (await (await t.request(`/api/mail/${created.id}`, { cookie: a.cookie })).json()) as {
          message: { text: string };
        }
      ).message.text,
      "Revised partial",
    );
    await data(
      await call(manage, "update_email", {
        organizationId: orgId,
        id: created.id,
        changes: { folder: "trash" },
      }),
    );
    assert.ok(
      (
        await rpc(
          await call(manage, "edit_draft", {
            requestId: crypto.randomUUID(),
            expectedRevision: created.sendRevision,
            organizationId: orgId,
            id: created.id,
            mailboxId: ownedBox!.id,
            text: "Must not overwrite",
          }),
        )
      ).result?.isError,
    );
    assert.equal(
      agentMailMutation.parse(
        (await data(await call(manage, "restore_email", { organizationId: orgId, id: created.id })))
          .message,
      ).folder,
      "drafts",
    );
    assert.ok(
      (
        await rpc(
          await call(manage, "update_email", {
            organizationId: orgId,
            id: created.id,
            changes: { folder: "sent" },
          }),
        )
      ).result?.isError,
    );
    assert.ok(
      (
        await rpc(
          await call(manage, "update_email", {
            organizationId: orgId,
            id: created.id,
            changes: {},
          }),
        )
      ).result?.isError,
    );
    assert.ok(
      (await rpc(await call(manage, "classify_email", { organizationId: orgId, id: created.id })))
        .result?.isError,
    );
    let aiCalls = 0;
    t.env.AI = {
      run: async () => {
        aiCalls++;
        return { answers: { category: { choice: cat.id, probabilities: { [cat.id]: 0.98 } } } };
      },
    } as unknown as Ai;
    const classified = agentMailMutation.parse(
      (
        await data(
          await call(manage, "classify_email", {
            organizationId: orgId,
            id: created.id,
            model: "clef",
          }),
        )
      ).message,
    );
    assert.equal(classified.categoryId, cat.id);
    assert.equal(classified.classificationModel, "clef");
    const [foreignCat] = await db
      .select()
      .from(category)
      .where(eq(category.organizationId, foreignBox!.organizationId));
    const [foreignMail] = await db
      .insert(mail)
      .values({
        id: crypto.randomUUID(),
        organizationId: foreignBox!.organizationId,
        mailboxId: foreignBox!.id,
        from: foreignBox!.address,
        to: "local@example.test",
        subject: "Foreign secret",
        text: "Foreign secret",
        senderName: "Other",
        folder: "drafts",
        originFolder: "drafts",
        receivedAt: now.toISOString(),
      })
      .returning();
    for (const [name, args] of [
      ["update_email", { id: foreignMail!.id, changes: { starred: true } }],
      ["update_email", { id: created.id, changes: { categoryId: foreignCat!.id } }],
      ["restore_email", { id: foreignMail!.id }],
      ["classify_email", { id: foreignMail!.id }],
      [
        "edit_draft",
        {
          requestId: crypto.randomUUID(),
          expectedRevision: edited.appliedRevision,
          id: created.id,
          mailboxId: foreignBox!.id,
        },
      ],
      [
        "edit_draft",
        {
          requestId: crypto.randomUUID(),
          expectedRevision: edited.appliedRevision,
          id: created.id,
          mailboxId: ownedBox!.id,
          replyToId: foreignMail!.id,
        },
      ],
      ["edit_category", { id: foreignCat!.id, name: "Stolen" }],
      ["remove_category", { id: foreignCat!.id }],
    ] as const) {
      const response = await rpc(
        await call(name.includes("category") ? categories : manage, name, {
          organizationId: orgId,
          ...args,
        }),
      );
      assert.ok(response.result?.isError);
      assert.ok(!JSON.stringify(response).includes("Foreign secret"));
    }
    await db.update(mail).set({ deliveryState: "uncertain" }).where(eq(mail.id, created.id));
    for (const [name, args] of [
      ["update_email", { changes: { starred: false } }],
      ["restore_email", {}],
      [
        "edit_draft",
        {
          requestId: crypto.randomUUID(),
          expectedRevision: edited.appliedRevision,
          mailboxId: ownedBox!.id,
        },
      ],
      ["classify_email", {}],
    ] as const)
      assert.ok(
        (await rpc(await call(manage, name, { organizationId: orgId, id: created.id, ...args })))
          .result?.isError,
      );
    assert.equal(aiCalls, 1);
    await data(await call(categories, "remove_category", { organizationId: orgId, id: cat.id }));
    const [retained] = await db.select().from(mail).where(eq(mail.id, created.id));
    assert.equal(retained!.categoryId, null);
    assert.equal(retained!.classificationModel, null);
    assert.equal(retained!.text, "Revised partial");
    t.env.AUTH_RATE_LIMITER = denyAll();
    assert.equal(
      (
        await call(manage, "update_email", {
          organizationId: orgId,
          id: created.id,
          changes: { starred: false },
        })
      ).status,
      429,
    );
    assert.equal((await call(old, "list_categories", { organizationId: orgId })).status, 200);
    t.env.AUTH_RATE_LIMITER = allowAll();
    await db
      .delete(member)
      .where(and(eq(member.organizationId, orgId), eq(member.userId, ownMember!.userId)));
    assert.ok(
      (
        await rpc(
          await call(categories, "create_category", { organizationId: orgId, name: "Revoked" }),
        )
      ).result?.isError,
    );
    await db.delete(oauthConsent).where(eq(oauthConsent.id, grantId));
    assert.equal(
      (
        await call(manage, "update_email", {
          organizationId: orgId,
          id: created.id,
          changes: { starred: true },
        })
      ).status,
      401,
    );
    assert.ok(!t.logs.some((record) => JSON.stringify(record).includes("Private draft content")));
  } finally {
    globalThis.fetch = originalFetch;
    await t.dispose();
  }
});

// Pause immediately before the actual SQL update to reproduce a competing writer.
function beforeUpdate(db: Database, intervene: () => Promise<void>): Database {
  return new Proxy(db, {
    get(target, key) {
      if (key === "update")
        return (table: typeof mail) => ({
          set: (body: Record<string, unknown>) => ({
            where: (predicate: SQL | undefined) => ({
              returning: async () => {
                await intervene();
                return db.update(table).set(body).where(predicate).returning();
              },
            }),
          }),
        });
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("message writes reject a deleted category and draft edits reject concurrent archival", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("atomic-management@example.test");
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { id: string }[] };
    const created = (await (
      await t.request("/api/mail/drafts", {
        cookie: owner.cookie,
        method: "POST",
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          mailboxId: mailboxes[0]!.id,
          text: "Keep me",
        }),
      })
    ).json()) as { message: { id: string } };
    const db = createDb(t.env.DB),
      [message] = await db.select().from(mail).where(eq(mail.id, created.message.id));
    const [cat] = await db
      .insert(category)
      .values({
        id: crypto.randomUUID(),
        organizationId: message!.organizationId,
        name: "Concurrent",
      })
      .returning();
    await assert.rejects(
      updateMessage(
        beforeUpdate(db, async () => {
          await db.delete(category).where(eq(category.id, cat!.id));
        }),
        message!.organizationId,
        message!.id,
        { categoryId: cat!.id },
      ),
      /Message or category changed/,
    );
    await assert.rejects(
      editMessageDraft(
        beforeUpdate(db, async () => {
          await db.update(mail).set({ folder: "trash" }).where(eq(mail.id, message!.id));
        }),
        message!.organizationId,
        message!.id,
        {
          ...draftInput.parse({ mailboxId: message!.mailboxId, text: "Overwrite" }),
          expected: await draftExpected(t, message!.id),
        },
      ),
      /draft changed/,
    );
    const [after] = await db.select().from(mail).where(eq(mail.id, message!.id));
    assert.equal(after!.text, "Keep me");
    assert.equal(after!.folder, "trash");
    assert.equal(after!.categoryId, null);
    const env = {
      ...t.env,
      AI: {
        run: async () => {
          await db.update(mail).set({ deliveryState: "sending" }).where(eq(mail.id, message!.id));
          return {
            answers: {
              category: { choice: "uncategorized", probabilities: { uncategorized: 0.9 } },
            },
          };
        },
      } as unknown as Ai,
    };
    const result = await classifyMessage(
      db,
      env,
      message!.organizationId,
      message!.id,
      "clef-flash",
    );
    assert.equal(result.deliveryState, "sending");
    assert.equal(result.classificationModel, null);
  } finally {
    await t.dispose();
  }
});
