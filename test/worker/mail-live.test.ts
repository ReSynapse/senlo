import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mailbox } from "../../src/worker/db/schema/index.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import {
  MAIL_LIVE_LIFETIME_MS,
  MAIL_LIVE_SIGNAL,
  broadcastMailChanged,
  expireMailLiveSockets,
} from "../../src/worker/mail-live.ts";
import { createLogger, type LogFields } from "../../src/worker/observability/log.ts";

function fakeSocket(openedAt: number, options: { failSend?: boolean } = {}) {
  const sent: string[] = [],
    closed: number[] = [];
  return {
    sent,
    closed,
    socket: {
      deserializeAttachment: () => ({ openedAt }),
      send(data: string) {
        if (options.failSend) throw new Error("closing");
        sent.push(data);
      },
      close(code: number) {
        closed.push(code);
      },
    } as unknown as WebSocket,
  };
}

/** Records which workspace object each request reached. */
function fakeNamespace(response: () => Response | Promise<Response> = () => new Response(null)) {
  const calls: { name: string; url: string; method: string; upgrade: string | null }[] = [];
  const namespace = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      async fetch(url: string, init: RequestInit = {}) {
        calls.push({
          name: id.name,
          url,
          method: init.method ?? "GET",
          upgrade: new Headers(init.headers).get("upgrade"),
        });
        return response();
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { calls, namespace };
}

test("the signal carries no mail content and reaches every open socket", () => {
  assert.deepEqual(JSON.parse(MAIL_LIVE_SIGNAL), { type: "mail.changed" });
  const open = fakeSocket(0),
    closing = fakeSocket(0, { failSend: true });
  const ctx = { getWebSockets: () => [open.socket, closing.socket] };
  assert.equal(broadcastMailChanged(ctx), 1);
  assert.deepEqual(open.sent, [MAIL_LIVE_SIGNAL]);
});

test("sockets close at their lifetime so the Worker checks the session again", () => {
  const now = 10 * MAIL_LIVE_LIFETIME_MS;
  const expired = fakeSocket(now - MAIL_LIVE_LIFETIME_MS),
    fresh = fakeSocket(now - 1_000),
    newer = fakeSocket(now);
  const ctx = { getWebSockets: () => [expired.socket, fresh.socket, newer.socket] };
  assert.equal(expireMailLiveSockets(ctx, now), now - 1_000 + MAIL_LIVE_LIFETIME_MS);
  assert.deepEqual(expired.closed, [4000]);
  assert.deepEqual(fresh.closed, []);
  assert.equal(expireMailLiveSockets({ getWebSockets: () => [] }, now), null);
});

test("the live route checks the session, membership, upgrade and origin", async () => {
  const t = await createTestApp();
  try {
    const upgrade = { upgrade: "websocket" };
    assert.equal((await t.request("/api/mail/live", { headers: upgrade })).status, 401);
    const owner = await t.signUp("live-owner@example.test");
    assert.equal((await t.request("/api/mail/live", { cookie: owner.cookie })).status, 426);
    assert.equal(
      (
        await t.request("/api/mail/live", {
          cookie: owner.cookie,
          headers: { ...upgrade, "sec-fetch-site": "cross-site" },
        })
      ).status,
      403,
    );
    // Without the binding (Node tests, misconfiguration) the page keeps focus refresh.
    assert.equal(
      (await t.request("/api/mail/live", { cookie: owner.cookie, headers: upgrade })).status,
      503,
    );
    const live = fakeNamespace();
    t.env.MAIL_LIVE = live.namespace;
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { id: string }[] };
    const [box] = await createDb(t.env.DB)
      .select()
      .from(mailbox)
      .where(eq(mailbox.id, mailboxes[0]!.id));
    // Node cannot build a 101 response, so the fake object refuses the upgrade.
    const refused = await t.request("/api/mail/live", { cookie: owner.cookie, headers: upgrade });
    assert.equal(refused.status, 503);
    assert.deepEqual(live.calls, [
      {
        name: box!.organizationId,
        url: "https://mail-live.internal/connect",
        method: "GET",
        upgrade: "websocket",
      },
    ]);
  } finally {
    await t.dispose();
  }
});

test("a categorised arrival signals its workspace; a failed signal never blocks mail", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("live-arrival@example.test");
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { id: string }[] };
    const db = createDb(t.env.DB);
    const [box] = await db.select().from(mailbox).where(eq(mailbox.id, mailboxes[0]!.id));
    assert.ok(box);
    t.env.AI = {
      async run() {
        return { answers: { spam: { choice: "not_spam", probabilities: { not_spam: 0.99 } } } };
      },
    } as unknown as NonNullable<AppBindings["AI"]>;
    const logs: LogFields[] = [];
    const log = createLogger({}, { sink: (_, record) => logs.push(record) });
    async function deliver(subject: string) {
      const bytes = new TextEncoder().encode(
        [
          "From: Remote <person@remote.example.test>",
          `To: ${box!.address}`,
          `Subject: ${subject}`,
          `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Private live body.",
          "",
        ].join("\r\n"),
      );
      const pending: Promise<unknown>[] = [];
      const receipt = await receiveInbound(
        {
          from: "person@remote.example.test",
          to: box!.address,
          rawSize: bytes.length,
          raw: new ReadableStream({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          headers: new Headers(),
          setReject(reason) {
            throw new Error(`Unexpected rejection: ${reason}`);
          },
          forward: async () => ({ messageId: "not-used" }),
          reply: async () => ({ messageId: "not-used" }),
        },
        t.env,
        { waitUntil: (promise) => void pending.push(promise) },
        { log },
      );
      await Promise.all(pending);
      return receipt;
    }

    const live = fakeNamespace();
    t.env.MAIL_LIVE = live.namespace;
    assert.ok(await deliver("Live hello"));
    assert.deepEqual(live.calls, [
      {
        name: box.organizationId,
        url: "https://mail-live.internal/notify",
        method: "POST",
        upgrade: null,
      },
    ]);

    const broken = fakeNamespace(() => Promise.reject(new Error("object unavailable")));
    t.env.MAIL_LIVE = broken.namespace;
    const receipt = await deliver("Live failure");
    assert.ok(receipt?.mailId);
    assert.equal(broken.calls.length, 1);
    assert.ok(logs.some((record) => record.event === "mail.live_notify_failed"));
    const text = JSON.stringify(logs);
    for (const secret of ["Private live body", "Live hello", "person@remote.example.test"])
      assert.equal(text.includes(secret), false, secret);
  } finally {
    await t.dispose();
  }
});
