import { draftExpected } from "../support/draft.ts";
import { sendInput } from "../support/send.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import type { DomainProvider } from "../../src/worker/domains.ts";
import { assertStepUp } from "../support/mcp-access.ts";

test("mail, categories and linked events enforce workspace ownership", async () => {
  const t = await createTestApp({ MAIL_DOMAIN: "senlo.me" });
  try {
    const a = await t.signUp("alice@example.test", "Alice"),
      b = await t.signUp("bob@example.test", "Bob");
    const call = (path: string, cookie: string, method = "GET", body?: unknown) =>
      t.request(path, {
        cookie,
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const boxes = (await (await call("/api/mailboxes", a.cookie)).json()) as {
      mailboxes: { id: string; address: string }[];
    };
    assert.equal(boxes.mailboxes[0]!.address, "alice@senlo.me");
    const draft = await call("/api/mail/drafts", a.cookie, "POST", {
      requestId: crypto.randomUUID(),
      mailboxId: boxes.mailboxes[0]!.id,
      to: "recipient@example.test",
      subject: "Hello",
      text: "Let's meet.",
    });
    assert.equal(draft.status, 201);
    const { message } = (await draft.json()) as { message: { id: string } };
    assert.equal((await call(`/api/mail/${message.id}`, b.cookie)).status, 404);
    assert.equal(
      (await call(`/api/mail/${message.id}`, a.cookie, "PATCH", { folder: "sent" })).status,
      422,
    );
    assert.equal(
      (
        await call("/api/events", b.cookie, "POST", {
          title: "Foreign",
          start: "2026-10-10T10:00:00Z",
          end: "2026-10-10T11:00:00Z",
          timezone: "Europe/Brussels",
          sourceMailId: message.id,
        })
      ).status,
      404,
    );
    const event = await call("/api/events", a.cookie, "POST", {
      title: "Meeting",
      start: "2026-10-10T10:00:00Z",
      end: "2026-10-10T11:00:00Z",
      timezone: "Europe/Brussels",
      sourceMailId: message.id,
    });
    assert.equal(event.status, 201);
    const eventBody = (await event.json()) as { event: { id: string; sourceMailId: string } };
    assert.equal(eventBody.event.sourceMailId, message.id);
    assert.equal((await call(`/api/events/${eventBody.event.id}`, b.cookie, "DELETE")).status, 404);
    const sends = await Promise.all([
      call(`/api/mail/${message.id}/send`, a.cookie, "POST", await sendInput(t, message.id)),
      call(`/api/mail/${message.id}/send`, a.cookie, "POST", await sendInput(t, message.id)),
    ]);
    assert.deepEqual(sends.map((r) => r.status).sort(), [200, 409]);
    assert.equal(t.outbox.filter((m) => m.template === "user-message").length, 1);
    assert.equal(
      (await call(`/api/mail/${message.id}`, a.cookie, "PATCH", { starred: true })).status,
      200,
    );
    assert.equal(
      (await call(`/api/mail/${message.id}`, a.cookie, "PATCH", { folder: "trash" })).status,
      200,
    );
    assert.equal(
      (await call(`/api/mail/${message.id}/send`, a.cookie, "POST", await sendInput(t, message.id)))
        .status,
      409,
    );
    const output = await (await call("/api/mail", a.cookie)).json();
    assert.ok(!JSON.stringify(output).includes("organizationId"));
  } finally {
    await t.dispose();
  }
});

test("partial drafts can be saved and edited but cannot be delivered until complete", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("draft-owner@example.test"),
      other = await t.signUp("draft-other@example.test");
    const call = (path: string, method: string, body: unknown, cookie = owner.cookie) =>
      t.request(path, { method, cookie, body: JSON.stringify(body) });
    const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
      mailboxes: { id: string }[];
    };
    const mailboxId = boxes.mailboxes[0]!.id;
    const created = await call("/api/mail/drafts", "POST", {
      requestId: crypto.randomUUID(),
      mailboxId,
      to: "unfinished",
      text: "Thinking",
    });
    assert.equal(created.status, 201);
    const { message } = (await created.json()) as { message: { id: string; subject: string } };
    assert.equal(message.subject, "");
    assert.equal(
      (await call(`/api/mail/${message.id}/send`, "POST", await sendInput(t, message.id))).status,
      422,
    );
    assert.equal(t.outbox.filter((m) => m.template === "user-message").length, 0);
    assert.equal(
      (
        await call(
          `/api/mail/drafts/${message.id}`,
          "PUT",
          { expected: await draftExpected(t, message.id), mailboxId },
          other.cookie,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await call(`/api/mail/drafts/${message.id}`, "PUT", {
          expected: await draftExpected(t, message.id),
          mailboxId,
          to: "recipient@example.test",
          subject: "Finished",
          text: "Ready",
        })
      ).status,
      200,
    );
    assert.equal(
      (await call(`/api/mail/${message.id}/send`, "POST", await sendInput(t, message.id))).status,
      200,
    );
    assert.equal(t.outbox.filter((m) => m.template === "user-message").length, 1);
    assert.equal(
      (
        await call(`/api/mail/drafts/${message.id}`, "PUT", {
          expected: await draftExpected(t, message.id),
          mailboxId,
          text: "Cannot edit sent",
        })
      ).status,
      409,
    );
  } finally {
    await t.dispose();
  }
});

test("a concurrent draft edit cannot cause delivery of a stale message version", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("draft-race@example.test");
    const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
      mailboxes: { id: string }[];
    };
    const body = {
      mailboxId: boxes.mailboxes[0]!.id,
      to: "race-recipient@example.test",
      subject: "Version one",
      text: "Original text",
    };
    const call = (path: string, method: string, data: unknown) =>
      t.request(path, { cookie: owner.cookie, method, body: JSON.stringify(data) });
    const created = await call("/api/mail/drafts", "POST", {
      requestId: crypto.randomUUID(),
      ...body,
    });
    const { message } = (await created.json()) as { message: { id: string } };
    const [sent, edited] = await Promise.all([
      call(`/api/mail/${message.id}/send`, "POST", await sendInput(t, message.id)),
      call(`/api/mail/drafts/${message.id}`, "PUT", {
        expected: await draftExpected(t, message.id),
        ...body,
        subject: "Version two",
        text: "Updated text",
      }),
    ]);
    assert.ok([200, 409].includes(sent.status));
    assert.ok([200, 409].includes(edited.status));
    const latest = (await (
      await t.request(`/api/mail/${message.id}`, { cookie: owner.cookie })
    ).json()) as { message: { text: string; subject: string } };
    const delivered = t.outbox.filter((m) => m.template === "user-message");
    if (sent.status === 200) {
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0]!.text, latest.message.text);
      assert.equal(delivered[0]!.subject, latest.message.subject);
    } else assert.equal(delivered.length, 0);
  } finally {
    await t.dispose();
  }
});

test("domain ownership proof, global claim and payment gates", async () => {
  let proof: string[] = [],
    setups = 0;
  const provider: DomainProvider = {
    quote: async (name) => ({
      name,
      registrable: true,
      registrationAmount: 1200,
      renewalAmount: 1200,
      currency: "usd",
      reason: null,
    }),
    txt: async () => proof,
    zone: async () => ({ id: "zone", nameservers: ["one.test", "two.test"], active: true }),
    setup: async () => {
      setups++;
      return true;
    },
    register: async () => {
      throw new Error("Must not purchase in test");
    },
    registration: async () => "pending",
  };
  const t = await createTestApp({}, { domains: () => provider });
  try {
    const a = await t.signUp("a@example.test"),
      b = await t.signUp("b@example.test");
    const call = (path: string, cookie: string, body: unknown) =>
      t.request(path, { cookie, method: "POST", body: JSON.stringify(body) });
    const response = await call("/api/domains", a.cookie, { name: "owned.example" });
    assert.equal(response.status, 201);
    const { domain } = (await response.json()) as {
      domain: { id: string; verificationValue: string };
    };
    assert.equal((await call(`/api/domains/${domain.id}/setup`, a.cookie, {})).status, 422);
    assert.equal(setups, 0);
    assert.equal((await call(`/api/domains/${domain.id}/verify`, a.cookie, {})).status, 422);
    assert.equal((await call(`/api/domains/${domain.id}/verify`, b.cookie, {})).status, 404);
    proof = [domain.verificationValue];
    assert.equal((await call(`/api/domains/${domain.id}/verify`, a.cookie, {})).status, 200);
    const other = (await (
      await call("/api/domains", b.cookie, { name: "owned.example" })
    ).json()) as { domain: { id: string; verificationValue: string } };
    proof = [other.domain.verificationValue];
    assert.equal((await call(`/api/domains/${other.domain.id}/verify`, b.cookie, {})).status, 409);
    assert.equal((await call(`/api/domains/${domain.id}/setup`, a.cookie, {})).status, 200);
    assert.equal(
      (
        await call("/api/mailboxes", a.cookie, {
          domainId: domain.id,
          localPart: "hello",
          name: "Hello",
        })
      ).status,
      201,
    );
    const flags = (await (await t.request("/api/domains", { cookie: a.cookie })).json()) as {
      purchaseAvailable: boolean;
    };
    assert.equal(flags.purchaseAvailable, false);
    const unauth = await t.request("/api/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauth.status, 401);
    assert.ok(unauth.headers.get("www-authenticate"));
  } finally {
    await t.dispose();
  }
});

test("MCP discovery advertises resource-bound OAuth with PKCE", async () => {
  const t = await createTestApp();
  try {
    const resource = await t.request("/.well-known/oauth-protected-resource/api/mcp");
    assert.equal(resource.status, 200);
    const metadata = (await resource.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    assert.equal(metadata.resource, "https://app.test/api/mcp");
    assert.ok(metadata.scopes_supported.includes("mail:read"));
    const issuer = await t.request("/.well-known/oauth-authorization-server/api/auth");
    assert.equal(issuer.status, 200);
    const auth = (await issuer.json()) as {
      code_challenge_methods_supported: string[];
      registration_endpoint: string;
    };
    assert.ok(auth.code_challenge_methods_supported.includes("S256"));
    const registration = await t.request("/api/auth/oauth2/register", {
      method: "POST",
      body: JSON.stringify({
        client_name: "Senlo test client",
        redirect_uris: ["https://client.example.test/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: "openid profile mail:read mail:draft calendar:read calendar:write",
      }),
    });
    assert.equal(registration.status, 201, await registration.clone().text());
  } finally {
    await t.dispose();
  }
});

test("MCP tokens enforce scopes and current membership", async () => {
  const t = await createTestApp();
  const originalFetch = globalThis.fetch;
  try {
    const a = await t.signUp("mcp-a@example.test", "Agent Owner");
    const me = (await (await t.request("/api/me", { cookie: a.cookie })).json()) as {
      user: { id: string };
    };
    const { createDb } = await import("../../src/worker/db/client.ts");
    const { createAuth } = await import("../../src/worker/auth.ts");
    const { member, oauthClient, oauthConsent } =
      await import("../../src/worker/db/schema/index.ts");
    const { eq } = await import("drizzle-orm");
    const db = createDb(t.env.DB);
    const auth = createAuth(db, {
      appName: "senlo",
      baseURL: "https://app.test",
      secret: t.env.BETTER_AUTH_SECRET,
    });
    await auth.$context;
    const currentSession = await auth.api.getSession({
      headers: new Headers({ cookie: a.cookie }),
      query: { disableCookieCache: true },
    });
    assert.ok(currentSession);
    assert.equal(currentSession.user.id, me.user.id);
    const clientId = "test-mcp-client",
      now = new Date();
    await db.insert(oauthClient).values({
      id: crypto.randomUUID(),
      clientId,
      name: "Test Agent",
      disabled: false,
      redirectUris: ["https://client.example.test/callback"],
    });
    let grantId = crypto.randomUUID();
    await db.insert(oauthConsent).values({
      id: grantId,
      clientId,
      userId: me.user.id,
      scopes: ["mail:read"],
      createdAt: now,
      updatedAt: now,
    });
    const issuer = "https://app.test/api/auth",
      audience = "https://app.test/api/mcp";
    const token = (scope: string) =>
      auth.api.signJWT({
        body: {
          payload: {
            sub: me.user.id,
            scope,
            client_id: clientId,
            "https://senlo.me/consent": grantId,
            "https://senlo.me/session": currentSession.session.id,
            iat: Math.floor(Date.now() / 1000),
          },
          overrideOptions: { jwt: { issuer, audience, expirationTime: "10m" } },
        },
      });
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "https://app.test/api/auth/jwks")
        throw new Error("The MCP route fetched its own key set over HTTP.");
      return originalFetch(input, init);
    };
    const call = async (bearer: string, name: string, args: unknown = {}) =>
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
    await assertStepUp(
      await call((await token("mail:read")).token, "create_draft", {}),
      "mail:draft",
    );
    const [membership] = await db.select().from(member).where(eq(member.userId, me.user.id));
    const valid = await call((await token("mail:read")).token, "list_mailboxes", {
      organizationId: membership!.organizationId,
    });
    assert.equal(valid.status, 200, await valid.clone().text());
    assert.ok((await valid.text()).includes("@senlo.me"));
    // More than 200 newer messages must not hide an older search match.
    const { mail, mailbox } = await import("../../src/worker/db/schema/index.ts");
    const [box] = await db
      .select()
      .from(mailbox)
      .where(eq(mailbox.organizationId, membership!.organizationId));
    const searchFixtures = Array.from({ length: 211 }, (_, i) =>
      db.insert(mail).values({
        id: crypto.randomUUID(),
        organizationId: membership!.organizationId,
        mailboxId: box!.id,
        from: i === 210 ? "legacy@example.test" : "recent@example.test",
        to: box!.address,
        subject: i === 210 ? "Budget 10%_done" : "Recent 10xxdone",
        text: i === 210 ? "Needle in older mail" : "Newer correspondence",
        folder: "inbox",
        unread: false,
        receivedAt: i === 210 ? "2024-01-01T00:00:00.000Z" : "2026-10-09T10:00:00.000Z",
      }),
    );
    await db.batch([searchFixtures[0]!, ...searchFixtures.slice(1)]);
    const bearer = (await token("mail:read")).token;
    const search = await call(bearer, "search_emails", {
      organizationId: membership!.organizationId,
      query: "Needle",
    });
    assert.equal(search.status, 200);
    const searchRaw = await search.text();
    assert.match(searchRaw, /Budget 10%_done/);
    assert.match(searchRaw, /preview/);
    const searchRpc = JSON.parse(searchRaw.match(/^data: (.+)$/m)?.[1] || searchRaw) as {
      result: { structuredContent: { messages: Record<string, unknown>[] } };
    };
    assert.ok(!("text" in searchRpc.result.structuredContent.messages[0]!));
    assert.match(searchRaw, /https:\/\/app.test\/app\?workspace=/);
    const addressSearch = await call(bearer, "search_emails", {
      organizationId: membership!.organizationId,
      query: "legacy@example.test",
    });
    assert.match(await addressSearch.text(), /Budget 10%_done/);
    const literal = await t.request("/api/mail?q=10%25_", { cookie: a.cookie });
    const literalPage = (await literal.json()) as { messages: { subject: string }[] };
    assert.deepEqual(
      literalPage.messages.map((m) => m.subject),
      ["Budget 10%_done"],
    );
    const first = (await (
      await t.request("/api/mail?folder=inbox", { cookie: a.cookie })
    ).json()) as { messages: { id: string }[]; nextCursor: string };
    const second = (await (
      await t.request(`/api/mail?folder=inbox&cursor=${first.nextCursor}`, { cookie: a.cookie })
    ).json()) as { messages: { id: string }[] };
    assert.equal(first.messages.length, 50);
    assert.equal(second.messages.length, 50);
    assert.equal(new Set([...first.messages, ...second.messages].map((m) => m.id)).size, 100);
    // Existing create-only grants cannot edit/remove events, even when stored consent includes manage.
    await db
      .update(oauthConsent)
      .set({ scopes: ["mail:read", "calendar:read", "calendar:write", "calendar:manage"] })
      .where(eq(oauthConsent.id, grantId));
    const calendarRead = (await token("calendar:read")).token;
    const calendarWrite = (await token("calendar:write")).token;
    const calendarManage = (await token("calendar:manage")).token;
    for (const bearer of [calendarRead, calendarWrite]) {
      for (const tool of ["edit_event", "remove_event"]) {
        await assertStepUp(await call(bearer, tool, {}), "calendar:manage");
      }
    }
    const toolData = async (response: Response) => {
      assert.equal(response.status, 200);
      const raw = await response.text();
      const rpc = JSON.parse(raw.match(/^data: (.+)$/m)?.[1] || raw) as {
        result: { isError?: boolean; structuredContent: Record<string, unknown> };
      };
      assert.ok(!rpc.result.isError, raw);
      return rpc.result.structuredContent;
    };
    const summaryRecord = searchRpc.result.structuredContent.messages[0]!;
    const fullRead = await toolData(
      await call(bearer, "read_email", {
        organizationId: membership!.organizationId,
        id: summaryRecord.id,
      }),
    );
    assert.equal((fullRead.message as { text: string }).text, "Needle in older mail");
    assert.equal((fullRead.message as { url: string }).url, summaryRecord.url);
    const calendarArgs = { organizationId: membership!.organizationId };
    const createdEvent = await toolData(
      await call(calendarWrite, "create_event", {
        ...calendarArgs,
        title: "Agent planning",
        start: "2026-10-10T10:00:00Z",
        end: "2026-10-10T11:00:00Z",
        timezone: "UTC",
      }),
    );
    const createdCalendar = createdEvent.event as { id: string; revision: number };
    const readCalendar = await toolData(
      await call(calendarRead, "read_event", { ...calendarArgs, id: createdCalendar.id }),
    );
    assert.equal((readCalendar.event as { id: string }).id, createdCalendar.id);
    await toolData(
      await call(calendarManage, "edit_event", {
        ...calendarArgs,
        ...(readCalendar.event as Record<string, unknown>),
        title: "Agent rescheduled",
      }),
    );
    const queriedCalendar = await toolData(
      await call(calendarRead, "list_events", {
        ...calendarArgs,
        q: "rescheduled",
        start: "2026-10-01T00:00:00Z",
        end: "2026-11-01T00:00:00Z",
      }),
    );
    assert.equal((queriedCalendar.events as { title: string }[])[0]?.title, "Agent rescheduled");
    assert.equal(queriedCalendar.nextCursor, null);
    // Agents send local offsets; 11:30+01:00 is 10:30Z, inside the 10:00–11:00Z event.
    const offsetCalendar = await toolData(
      await call(calendarRead, "list_events", {
        ...calendarArgs,
        start: "2026-10-10T11:30:00+01:00",
        end: "2026-10-10T23:59:59+01:00",
      }),
    );
    assert.deepEqual(
      (offsetCalendar.events as { title: string }[]).map((event) => event.title),
      ["Agent rescheduled"],
    );
    await toolData(
      await call(calendarManage, "remove_event", { ...calendarArgs, id: createdCalendar.id }),
    );
    assert.equal(
      (await t.request(`/api/events/${createdCalendar.id}`, { cookie: a.cookie })).status,
      404,
    );
    const connection = await t.request("/api/agent-grants", { cookie: a.cookie });
    assert.equal(connection.status, 200);
    await t.request(`/api/agent-grants/${grantId}`, { cookie: a.cookie, method: "DELETE" });
    assert.equal(
      (
        await call((await token("mail:read")).token, "list_mailboxes", {
          organizationId: membership!.organizationId,
        })
      ).status,
      401,
    );
    grantId = crypto.randomUUID();
    await db.insert(oauthConsent).values({
      id: grantId,
      clientId,
      userId: me.user.id,
      scopes: ["mail:read"],
      createdAt: now,
      updatedAt: now,
    });
    await db.delete(member).where(eq(member.id, membership!.id));
    const revoked = await call((await token("mail:read")).token, "list_mailboxes", {
      organizationId: membership!.organizationId,
    });
    assert.ok((await revoked.text()).includes("access revoked"));
  } finally {
    globalThis.fetch = originalFetch;
    await t.dispose();
  }
});

test("mailboxes report the workspace inbox unread count independent of the listed folder", async () => {
  const t = await createTestApp();
  try {
    const a = await t.signUp("unread@example.test"),
      b = await t.signUp("other-unread@example.test");
    const unread = async (cookie: string) =>
      ((await (await t.request("/api/mailboxes", { cookie })).json()) as { inboxUnread: number })
        .inboxUnread;
    assert.equal(await unread(a.cookie), 0);
    await t.request("/api/demo", { cookie: a.cookie, method: "POST", body: "{}" });
    const { messages } = (await (
      await t.request("/api/mail?folder=inbox", { cookie: a.cookie })
    ).json()) as { messages: { id: string; unread: boolean }[] };
    const before = messages.filter((m) => m.unread).length;
    assert.ok(before > 0);
    assert.equal(await unread(a.cookie), before);
    assert.equal(await unread(b.cookie), 0);
    const first = messages.find((m) => m.unread)!;
    const patched = await t.request(`/api/mail/${first.id}`, {
      cookie: a.cookie,
      method: "PATCH",
      body: JSON.stringify({ unread: false }),
    });
    assert.equal(patched.status, 200);
    assert.equal(await unread(a.cookie), before - 1);
  } finally {
    await t.dispose();
  }
});
