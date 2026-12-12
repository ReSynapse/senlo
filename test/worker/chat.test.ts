import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp, mergeCookies } from "../support/app.ts";
import type { AppBindings } from "../../src/worker/env.ts";

const MARKER = "chat-plaintext-marker-5c1e";
const MODEL = "@cf/test/chat-model";

/** A workspace owner with a second member, a stranger, and a fake model that
 * records every request it receives. */
async function setup(overrides: Partial<AppBindings> = {}) {
  const calls: {
    model: string;
    input: { messages: { role: string; content: string }[] };
    options: unknown;
  }[] = [];
  let fail: Error | null = null;
  let respond: (input: { messages: { role: string; content: string }[] }) => unknown = () => ({
    response: "Here is a summary.",
    usage: { prompt_tokens: 300, completion_tokens: 40 },
  });
  const t = await createTestApp({
    CHAT_MODEL: MODEL,
    AI_GATEWAY_ID: "senlo-test",
    AI: {
      async run(model: string, input: never, options: unknown) {
        calls.push({ model, input, options });
        if (fail) throw fail;
        return respond(input);
      },
    } as unknown as AppBindings["AI"],
    ...overrides,
  });
  const owner = await t.signUp("chat-owner@example.test");
  const mate = await t.signUp("chat-mate@example.test");
  const stranger = await t.signUp("chat-stranger@example.test");
  const org = await t.env.DB.prepare(
    "SELECT m.organization_id AS id FROM member m JOIN user u ON u.id=m.user_id WHERE u.email=?",
  )
    .bind("chat-owner@example.test")
    .first<{ id: string }>();
  await t.env.DB.prepare(
    "INSERT INTO member(id,organization_id,user_id,role,created_at) SELECT ?,?,id,'member',? FROM user WHERE email=?",
  )
    .bind(crypto.randomUUID(), org!.id, Date.now(), "chat-mate@example.test")
    .run();
  const active = await t.request("/api/auth/organization/set-active", {
    cookie: mate.cookie,
    method: "POST",
    body: JSON.stringify({ organizationId: org!.id }),
  });
  assert.equal(active.status, 200, await active.clone().text());
  mate.cookie = mergeCookies(mate.cookie, active);
  const call = (cookie: string, path: string, body?: unknown) =>
    t.request(path, {
      cookie,
      method: body === undefined ? "GET" : "POST",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const draft = async (cookie: string, subject: string, text: string) => {
    const boxes = (await (await call(cookie, "/api/mailboxes")).json()) as {
      mailboxes: { id: string }[];
    };
    const response = await call(cookie, "/api/mail/drafts", {
      requestId: crypto.randomUUID(),
      mailboxId: boxes.mailboxes[0]!.id,
      to: "someone@example.test",
      subject,
      text,
    });
    assert.equal(response.status, 201, await response.clone().text());
    return ((await response.json()) as { message: { id: string } }).message.id;
  };
  const ask = (cookie: string, question: string, mailIds: string[] = []) =>
    call(cookie, "/api/chat/messages", {
      messages: [{ role: "user", content: question }],
      mailIds,
    });
  return {
    ...t,
    owner,
    mate,
    stranger,
    orgId: org!.id,
    calls,
    failWith: (error: Error | null) => (fail = error),
    respondWith: (next: typeof respond) => (respond = next),
    call,
    draft,
    ask,
  };
}

test("foreign, missing and no-longer-shared mail is refused before any model call", async () => {
  const t = await setup();
  try {
    const mine = await t.draft(t.owner.cookie, "Ours", "Shared with the workspace.");
    const theirs = await t.draft(t.stranger.cookie, "Theirs", `Private. ${MARKER}`);
    for (const ids of [[theirs], [crypto.randomUUID()], [mine, theirs]]) {
      const refused = await t.ask(t.owner.cookie, "Summarise", ids);
      assert.equal(refused.status, 404);
      assert.match(await refused.text(), /Message not found/);
    }
    // A member of the workspace may ask about its mail, until they are removed.
    assert.equal((await t.ask(t.mate.cookie, "Summarise", [mine])).status, 200);
    await t.env.DB.prepare(
      "DELETE FROM member WHERE organization_id=? AND user_id=(SELECT id FROM user WHERE email=?)",
    )
      .bind(t.orgId, "chat-mate@example.test")
      .run();
    assert.equal((await t.ask(t.mate.cookie, "Summarise", [mine])).status, 403);
    assert.equal(t.calls.length, 1);
    assert.ok(!t.calls.some((call) => JSON.stringify(call).includes(MARKER)));
    assert.equal((await t.request("/api/chat")).status, 401);
  } finally {
    await t.dispose();
  }
});

test("chat is off without a model, and the local stand-in answers only in development", async () => {
  const off = await setup({ CHAT_MODEL: "" });
  try {
    const settings = (await (await off.call(off.owner.cookie, "/api/chat")).json()) as {
      enabled: boolean;
    };
    assert.equal(settings.enabled, false);
    assert.equal((await off.ask(off.owner.cookie, "Hello")).status, 404);
  } finally {
    await off.dispose();
  }
  const local = await setup({ CHAT_MODEL: "captured" });
  try {
    const id = await local.draft(local.owner.cookie, "Plan", "Text");
    const body = (await (await local.ask(local.owner.cookie, "What is this?", [id])).json()) as {
      reply: string;
    };
    assert.equal(body.reply, "Local test answer for: What is this? (1 attached message) [1]");
    assert.equal(local.calls.length, 0);
  } finally {
    await local.dispose();
  }
});
