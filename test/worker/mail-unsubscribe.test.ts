import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox } from "../../src/worker/db/schema/index.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import * as contracts from "../../src/core/contracts/mail.ts";

const TOKEN_URL = "https://news.example.com/u/secret-token-123?list=weekly";

function raw(address: string, id: string, extra: string[]) {
  return new TextEncoder().encode(
    [
      "From: Weekly News <news@news.example.com>",
      `To: ${address}`,
      `Subject: Weekly ${id}`,
      `Message-ID: <${id}@news.example.com>`,
      "Date: Mon, 1 Jan 2024 09:30:00 +0000",
      ...extra,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "This week in news.",
      "",
    ].join("\r\n"),
  );
}

async function setup() {
  const t = await createTestApp(),
    owner = await t.signUp("unsubscribe-owner@example.test", "Owner"),
    other = await t.signUp("unsubscribe-other@example.test", "Other"),
    db = createDb(t.env.DB);
  await t.request("/api/mailboxes", { cookie: owner.cookie });
  const [box] = await db.select().from(mailbox);
  assert.ok(box);
  async function deliver(id: string, extra: string[]) {
    const bytes = raw(box!.address, id, extra);
    const receipt = await receiveInbound(
      {
        from: "bounce@news.example.com",
        to: box!.address,
        rawSize: bytes.length,
        raw: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        headers: new Headers(),
        setReject() {},
        forward: async () => ({ messageId: "unused" }),
        reply: async () => ({ messageId: "unused" }),
      },
      t.env,
      { waitUntil() {} },
      { dispatchForwarding: false },
    );
    assert.ok(receipt);
    return receipt.mailId;
  }
  const read = async (id: string, cookie = owner.cookie) => {
    const response = await t.request(`/api/mail/${id}`, { cookie });
    assert.equal(response.status, 200);
    return contracts.getMail.response.parse(await response.json()).message;
  };
  const unsubscribe = (id: string, cookie: string | null = owner.cookie) =>
    t.request(`/api/mail/${id}/unsubscribe`, {
      cookie: cookie ?? undefined,
      method: "POST",
      body: "{}",
    });
  return { ...t, db, box, owner, other, deliver, read, unsubscribe };
}

test("arrival keeps only the checked List-Unsubscribe addresses and the reader receives them", async () => {
  const t = await setup();
  try {
    const both = await t.deliver("both", [
      `List-Unsubscribe: <mailto:leave@news.example.com?subject=stop>,\r\n <${TOKEN_URL}>`,
      "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
    ]);
    const plain = await t.deliver("plain", []);
    const insecure = await t.deliver("insecure", ["List-Unsubscribe: <http://news.example.com/u>"]);
    assert.deepEqual((await t.read(both)).unsubscribe, {
      url: TOKEN_URL,
      mailto: { address: "leave@news.example.com", subject: "stop" },
      oneClick: true,
    });
    assert.equal((await t.read(plain)).unsubscribe, null);
    assert.equal((await t.read(insecure)).unsubscribe, null);
    // List rows carry it too, so the reader can offer it without another read.
    const list = await t.request("/api/mail?folder=inbox&body=preview", { cookie: t.owner.cookie });
    const rows = contracts.listMail.response.parse(await list.json()).messages;
    assert.equal(rows.find((row) => row.id === both)?.unsubscribe?.oneClick, true);
  } finally {
    await t.dispose();
  }
});

test("one-click unsubscribe POSTs only the RFC 8058 body to the stored address, for its own workspace", async (ctx) => {
  const t = await setup();
  try {
    const id = await t.deliver("one-click", [
      `List-Unsubscribe: <${TOKEN_URL}>`,
      "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
    ]);
    const linkOnly = await t.deliver("link-only", [`List-Unsubscribe: <${TOKEN_URL}>`]);
    const requests: { url: string; init: RequestInit }[] = [];
    let answer: () => Response | Promise<Response> = () => new Response(null, { status: 202 });
    ctx.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit = {}) => {
      requests.push({ url: String(url), init });
      return answer();
    });

    // Signed out, another workspace and an unknown message reach nothing.
    assert.equal((await t.unsubscribe(id, null)).status, 401);
    assert.equal((await t.unsubscribe(id, t.other.cookie)).status, 404);
    assert.equal((await t.unsubscribe("missing")).status, 404);
    // A link without List-Unsubscribe-Post is the reader's to open, not ours to POST.
    const refused = await t.unsubscribe(linkOnly);
    assert.equal(refused.status, 409);
    assert.match(await refused.text(), /doesn’t offer one-click/);
    assert.equal(requests.length, 0);

    const response = await t.unsubscribe(id);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(contracts.unsubscribeMail.response.parse(await response.json()), {
      unsubscribed: true,
    });
    assert.equal(requests.length, 1);
    const [sent] = requests;
    assert.equal(sent!.url, TOKEN_URL);
    assert.equal(sent!.init.method, "POST");
    assert.equal(sent!.init.redirect, "manual");
    assert.equal(sent!.init.body, "List-Unsubscribe=One-Click");
    const headers = new Headers(sent!.init.headers);
    assert.equal(headers.get("content-type"), "application/x-www-form-urlencoded");
    for (const name of ["cookie", "authorization", "origin", "referer"])
      assert.equal(headers.get(name), null, name);
    assert.equal(sent!.init.credentials, undefined);
    // The address holds a personal token: it never reaches the logs.
    const logged = JSON.stringify(t.logs);
    assert.ok(!logged.includes("secret-token-123"));
    assert.ok(!logged.includes("news.example.com/u"));

    // A redirect after the POST counts as done and is not followed.
    answer = () => new Response(null, { status: 302, headers: { location: "https://x.test/" } });
    assert.equal((await t.unsubscribe(id)).status, 200);
    assert.equal(requests.length, 2);
    // A refusal and an unreachable sender are reported, not hidden.
    answer = () => new Response("nope", { status: 500 });
    const failed = await t.unsubscribe(id);
    assert.equal(failed.status, 502);
    assert.match(await failed.text(), /refused/);
    answer = () => {
      throw new TypeError("network down");
    };
    const unreachable = await t.unsubscribe(id);
    assert.equal(unreachable.status, 502);
    assert.match(await unreachable.text(), /didn’t answer/);
    assert.ok(!JSON.stringify(t.logs).includes("secret-token-123"));
  } finally {
    await t.dispose();
  }
});

test("one-click refuses a stored address that is no longer usable and never calls the sample newsletter", async (ctx) => {
  const t = await setup();
  try {
    let calls = 0;
    ctx.mock.method(globalThis, "fetch", async () => {
      calls++;
      return new Response(null, { status: 200 });
    });
    const id = await t.deliver("own-domain", [`List-Unsubscribe: <${TOKEN_URL}>`]);
    // A value written before a rule tightened: one-click to this app's own domain.
    await t.db
      .update(mail)
      .set({ unsubscribe: { url: "https://senlo.me/u", mailto: null, oneClick: true } })
      .where(eq(mail.id, id));
    assert.equal((await t.unsubscribe(id)).status, 409);
    await t.db
      .update(mail)
      .set({ unsubscribe: { url: "javascript:alert(1)", mailto: null, oneClick: true } })
      .where(eq(mail.id, id));
    assert.equal((await t.read(id)).unsubscribe, null);
    assert.equal((await t.unsubscribe(id)).status, 409);

    const loaded = await t.request("/api/demo", {
      cookie: t.owner.cookie,
      method: "POST",
      body: "{}",
    });
    assert.equal(loaded.status, 200, await loaded.clone().text());
    const [sample] = await t.db
      .select()
      .from(mail)
      .where(eq(mail.subject, "Your week, in perspective"));
    assert.ok(sample?.isDemo);
    assert.equal(sample.unsubscribe?.oneClick, true);
    assert.equal((await t.unsubscribe(sample.id)).status, 200);
    assert.equal(calls, 0);
  } finally {
    await t.dispose();
  }
});
