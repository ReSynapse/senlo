import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  automationCall,
  mail,
  mailbox,
  mailFilter,
  member,
  session,
  user,
} from "../../src/worker/db/schema/index.ts";
import {
  listMailFilters,
  mailFilterSchema,
  type MailFilter,
} from "../../src/core/contracts/mail-filters.ts";
import type { EndpointPayload } from "../../src/core/automation-endpoint.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import {
  classifyEndpointResponse,
  processAutomationCalls,
  pruneAutomationCalls,
  queueAutomationCalls,
} from "../../src/worker/automation-calls.ts";
import { RECONCILE_CENSUS, reconcileStatements } from "../../src/worker/restore-replay.ts";
import { checkServiceHealth } from "../../src/worker/service-health.ts";
import { consumeMailJobs } from "../../src/worker/mail-jobs.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { createLogger, type LogFields } from "../../src/worker/observability/log.ts";

const encoder = new TextEncoder();
const HOOK = "https://hooks.example.com/senlo?token=private-query-value";
const VERIFIED = [
  "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=remote.example.test; dkim=pass header.d=remote.example.test; dmarc=pass header.from=remote.example.test",
  "Received: from mail.remote.example.test (mail.remote.example.test [192.0.2.10]) by mx.cloudflare.net (Postfix) with ESMTPS id 4Xyz; Sat, 31 Oct 2026 10:00:00 +0000",
];

type Seen = { url: string; init: RequestInit; body: string };

/** Records every endpoint request; `answer` decides each response. */
function fakeFetch() {
  const seen: Seen[] = [];
  let answer: (index: number) => Response | Promise<Response> = () =>
    new Response(null, { status: 204 });
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? init.body : "";
    seen.push({ url: String(input), init, body });
    return answer(seen.length - 1);
  }) as typeof fetch;
  return {
    seen,
    fetcher,
    answer(next: typeof answer) {
      answer = next;
    },
  };
}

async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("automations-owner@example.test");
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { id: string }[] };
    const db = createDb(t.env.DB),
      [box] = await db.select().from(mailbox).where(eq(mailbox.id, mailboxes[0]!.id));
    assert.ok(box);
    const orgId = box.organizationId;
    const logs: LogFields[] = [];
    const log = createLogger({}, { sink: (_, record) => logs.push(record) });
    const net = fakeFetch();
    const realFetch = globalThis.fetch;
    globalThis.fetch = net.fetcher;
    async function deliver(
      options: { subject?: string; body?: string; attachment?: boolean } = {},
    ) {
      const from = "billing@remote.example.test";
      const head = [
        ...VERIFIED,
        `From: Remote Billing <${from}>`,
        `To: ${box!.address}`,
        "Cc: Team <team@example.test>, other@example.test",
        `Subject: ${options.subject ?? "Invoice 42"}`,
        `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
      ];
      const text = options.body ?? "Please find the invoice attached.";
      const lines = options.attachment
        ? [
            ...head,
            'Content-Type: multipart/mixed; boundary="b1"',
            "",
            "--b1",
            "Content-Type: text/plain; charset=utf-8",
            "",
            text,
            "--b1",
            'Content-Type: application/pdf; name="invoice.pdf"',
            'Content-Disposition: attachment; filename="invoice.pdf"',
            "",
            "%PDF-1.4 synthetic",
            "--b1--",
            "",
          ]
        : [...head, "Content-Type: text/plain; charset=utf-8", "", text, ""];
      const bytes = encoder.encode(lines.join("\r\n"));
      const pending: Promise<unknown>[] = [];
      const receipt = await receiveInbound(
        {
          from,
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
        { dispatchForwarding: false, log },
      );
      await Promise.all(pending);
      assert.ok(receipt);
      const [row] = await db.select().from(mail).where(eq(mail.id, receipt.mailId)).limit(1);
      assert.ok(row);
      return row;
    }
    const post = (path: string, body: unknown, cookie = owner.cookie, method = "POST") =>
      t.request(path, { method, cookie, body: JSON.stringify(body) });
    async function create(actions: Record<string, unknown>, name = "Invoices to the books") {
      const response = await post("/api/mail-filters", {
        id: crypto.randomUUID(),
        mailboxId: null,
        name,
        enabled: true,
        conditions: { subjectContains: "invoice" },
        actions,
      });
      assert.equal(response.status, 200, await response.clone().text());
      const json = (await response.json()) as { filter: MailFilter; endpointSecret?: string };
      return { filter: mailFilterSchema.parse(json.filter), secret: json.endpointSecret };
    }
    async function list(cookie = owner.cookie) {
      const response = await t.request("/api/mail-filters", { cookie });
      assert.equal(response.status, 200);
      return listMailFilters.response.parse(await response.json());
    }
    const calls = () => db.select().from(automationCall);
    return {
      t,
      db,
      box,
      orgId,
      owner,
      logs,
      log,
      net,
      deliver,
      post,
      create,
      list,
      calls,
      async dispose() {
        globalThis.fetch = realFetch;
        await t.dispose();
      },
    };
  });
}

async function teammate(f: Awaited<ReturnType<typeof setup>>, role: string) {
  const email = `automations-${role}-${crypto.randomUUID()}@example.test`;
  const person = await f.t.signUp(email);
  const [theirs] = await f.db.select({ id: user.id }).from(user).where(eq(user.email, email));
  assert.ok(theirs);
  await f.db.insert(member).values({
    id: crypto.randomUUID(),
    organizationId: f.orgId,
    userId: theirs.id,
    role,
    createdAt: new Date(),
  });
  await f.db
    .update(session)
    .set({ activeOrganizationId: f.orgId })
    .where(eq(session.userId, theirs.id));
  return person;
}

const verify = (secret: string, header: string, body: string) => {
  const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(header);
  assert.ok(match, header);
  const expected = createHmac("sha256", secret).update(`${match[1]}.${body}`).digest("hex");
  return expected === match[2];
};

test("an endpoint automation gets a secret once, sealed at rest, and members see only its host", async () => {
  const f = await setup();
  try {
    for (const url of [
      "http://hooks.example.com/x",
      "https://127.0.0.1/x",
      "https://localhost/x",
      "https://box.internal/x",
      // senlo's own domains (MAIL_DOMAIN and the app origin) are refused on the server.
      "https://hooks.senlo.me/x",
      `${new URL(f.t.env.APP_URL).origin}/api/x`,
    ]) {
      const refused = await f.post("/api/mail-filters", {
        id: crypto.randomUUID(),
        mailboxId: null,
        name: "Bad",
        enabled: true,
        conditions: { subjectContains: "invoice" },
        actions: { endpointUrl: url },
      });
      assert.equal(refused.status, 422, url);
    }
    const { filter, secret } = await f.create({ endpointUrl: HOOK });
    assert.match(secret ?? "", /^whsec_[a-f0-9]{64}$/);
    assert.equal(filter.actions.endpointUrl, HOOK);
    const [row] = await f.db.select().from(mailFilter).where(eq(mailFilter.id, filter.id));
    assert.ok(row?.endpointSecret);
    assert.equal(row.endpointSecret.includes(secret!.slice(6)), false, "never stored in the clear");
    assert.equal(row.archive, false);

    // An exact retry returns the automation without showing the secret again.
    const listed = await f.list();
    assert.equal(listed.filters[0]?.actions.endpointUrl, HOOK);

    const viewer = await teammate(f, "member");
    const seen = await f.list(viewer.cookie);
    assert.equal(seen.filters[0]?.actions.endpointUrl, "https://hooks.example.com");
    assert.equal(
      (
        await f.post(
          `/api/mail-filters/${filter.id}/endpoint-secret`,
          { revision: 0 },
          viewer.cookie,
        )
      ).status,
      403,
    );

    // Rotating returns a new secret once and bumps the revision.
    const rotated = await f.post(`/api/mail-filters/${filter.id}/endpoint-secret`, {
      revision: 0,
    });
    assert.equal(rotated.status, 200);
    const next = (await rotated.json()) as { filter: MailFilter; endpointSecret: string };
    assert.notEqual(next.endpointSecret, secret);
    assert.equal(next.filter.revision, 1);
    assert.equal(
      (await f.post(`/api/mail-filters/${filter.id}/endpoint-secret`, { revision: 0 })).status,
      409,
    );

    // Removing the address drops the secret; adding one back makes a new one.
    const edit = (revision: number, endpointUrl: string | null) =>
      f.post(
        `/api/mail-filters/${filter.id}`,
        {
          revision,
          mailboxId: null,
          name: filter.name,
          enabled: true,
          conditions: filter.conditions,
          actions: { star: true, endpointUrl },
        },
        f.owner.cookie,
        "PUT",
      );
    const cleared = await edit(1, null);
    assert.equal(cleared.status, 200);
    assert.equal(((await cleared.json()) as { endpointSecret?: string }).endpointSecret, undefined);
    const [plain] = await f.db.select().from(mailFilter).where(eq(mailFilter.id, filter.id));
    assert.equal(plain?.endpointSecret, null);
    const again = await edit(2, HOOK);
    const first = ((await again.json()) as { endpointSecret?: string }).endpointSecret ?? "";
    assert.match(first, /^whsec_/);

    // A new address gets a new secret, so the old receiver cannot sign for it.
    const moved = await edit(3, "https://hooks.example.org/senlo");
    assert.equal(moved.status, 200);
    const second = ((await moved.json()) as { endpointSecret?: string }).endpointSecret ?? "";
    assert.match(second, /^whsec_/);
    assert.notEqual(second, first);
    const [afterMove] = await f.db.select().from(mailFilter).where(eq(mailFilter.id, filter.id));
    assert.equal(afterMove?.endpointSecretGeneration, 3);

    // A client from before endpoints leaves the address out: it stays, with its secret.
    const legacy = (body: Record<string, unknown>, revision: number) =>
      f.post(
        `/api/mail-filters/${filter.id}`,
        {
          revision,
          mailboxId: null,
          name: filter.name,
          enabled: false,
          conditions: filter.conditions,
          actions: body,
        },
        f.owner.cookie,
        "PUT",
      );
    const kept = await legacy({ star: true }, 4);
    assert.equal(kept.status, 200, await kept.clone().text());
    const keptBody = (await kept.json()) as { filter: MailFilter; endpointSecret?: string };
    assert.equal(keptBody.filter.actions.endpointUrl, "https://hooks.example.org/senlo");
    assert.equal(keptBody.endpointSecret, undefined);
    const [afterKeep] = await f.db.select().from(mailFilter).where(eq(mailFilter.id, filter.id));
    assert.equal(afterKeep?.endpointSecret, afterMove?.endpointSecret);
    // Even with no other action, a kept endpoint is something to do.
    assert.equal((await legacy({}, 5)).status, 200);
    const [onlyEndpoint] = await f.db.select().from(mailFilter).where(eq(mailFilter.id, filter.id));
    assert.equal(onlyEndpoint?.star, false);
    assert.equal(onlyEndpoint?.endpointUrl, "https://hooks.example.org/senlo");
    // Null removes it; then nothing is left to do.
    assert.equal((await legacy({ endpointUrl: null }, 6)).status, 422);
    // No log line carries the address, its query or the secret.
    const logged = JSON.stringify(f.logs);
    assert.equal(logged.includes("private-query-value"), false);
    assert.equal(logged.includes("whsec_"), false);
  } finally {
    await f.dispose();
  }
});

test("matching mail is POSTed once as signed JSON with the documented payload", async () => {
  const f = await setup();
  try {
    const { filter, secret } = await f.create({ endpointUrl: HOOK, star: true });
    assert.ok(secret);
    const other = await f.deliver({ subject: "Lunch" });
    assert.equal(f.net.seen.length, 0, "no match, no call");
    assert.equal(other.filterId, null);

    const message = await f.deliver({
      attachment: true,
      body: "Invoice body " + "x".repeat(100_010),
    });
    assert.equal(message.filterId, filter.id);
    assert.equal(message.starred, true, "the other actions still apply");
    assert.equal(f.net.seen.length, 1);
    const [sent] = f.net.seen;
    assert.ok(sent);
    assert.equal(sent.url, HOOK);
    assert.equal(sent.init.method, "POST");
    assert.equal(sent.init.redirect, "manual");
    const headers = new Headers(sent.init.headers);
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(headers.get("senlo-event"), "mail.received");
    const payload = JSON.parse(sent.body) as EndpointPayload;
    assert.equal(headers.get("senlo-delivery"), payload.id);
    assert.equal(verify(secret, headers.get("senlo-signature") ?? "", sent.body), true);
    assert.equal(verify(`${secret}x`, headers.get("senlo-signature") ?? "", sent.body), false);
    assert.equal(payload.type, "mail.received");
    assert.deepEqual(payload.automation, { id: filter.id, name: filter.name });
    assert.equal(payload.message.id, message.id);
    assert.equal(
      payload.message.url,
      `${f.t.env.APP_URL}/app?workspace=${f.orgId}&mail=${message.id}`,
    );
    assert.equal(payload.message.mailbox, f.box.address);
    assert.equal(payload.message.deliveredTo, f.box.address);
    assert.deepEqual(payload.message.from, {
      address: "billing@remote.example.test",
      name: "Remote Billing",
    });
    assert.deepEqual(payload.message.cc, ["team@example.test", "other@example.test"]);
    assert.equal(payload.message.subject, "Invoice 42");
    assert.equal(payload.message.textTruncated, true);
    assert.equal(payload.message.text.length, 100_000);
    assert.deepEqual(payload.message.attachments, [
      { name: "invoice.pdf", type: "application/pdf", size: payload.message.attachments[0]!.size },
    ]);
    assert.equal(JSON.stringify(payload).includes("%PDF"), false, "no file bytes");
    assert.deepEqual(payload.message.senderAuthentication, { dmarc: "pass" });

    const [call] = await f.calls();
    assert.equal(call?.id, payload.id);
    assert.equal(call?.state, "delivered");
    assert.equal(call?.responseStatus, 204);
    const listed = await f.list();
    assert.equal(listed.filters[0]?.calls[0]?.state, "delivered");

    // A repeated job finds the message handled: no second call.
    await processAutomationCalls(f.t.env, { log: f.log });
    assert.equal(f.net.seen.length, 1);
    const logged = JSON.stringify(f.logs);
    for (const secretText of ["private-query-value", "Invoice body", secret])
      assert.equal(logged.includes(secretText), false, secretText);
  } finally {
    await f.dispose();
  }
});

test("5xx, 429 and network failures retry with backoff, then give up; redirects and 4xx fail at once", async () => {
  const f = await setup();
  try {
    assert.deepEqual(classifyEndpointResponse(302), {
      state: "failed",
      error: "redirect",
      status: 302,
    });
    assert.equal(classifyEndpointResponse(404).state, "failed");
    assert.equal(classifyEndpointResponse(429).state, "retry");
    assert.equal(classifyEndpointResponse(503).state, "retry");

    await f.create({ endpointUrl: HOOK });
    f.net.answer(() => new Response(null, { status: 503 }));
    await f.deliver();
    let [call] = await f.calls();
    assert.ok(call);
    assert.equal(call.state, "pending");
    assert.equal(call.attempts, 1);
    assert.equal(call.responseStatus, 503);
    assert.ok(call.nextAttemptAt > Date.now() + 25_000, "30 s before the second attempt");

    // Each due sweep makes one more attempt until the fifth; the delivery ID stays.
    let clock = call.nextAttemptAt + 1;
    f.net.answer((index) =>
      index % 2
        ? Promise.reject(new TypeError("network down"))
        : new Response(null, { status: 429 }),
    );
    for (let attempt = 2; attempt <= 5; attempt++) {
      await processAutomationCalls(f.t.env, { log: f.log, now: () => clock });
      [call] = await f.calls();
      assert.ok(call);
      assert.equal(call.attempts, attempt);
      clock = call.nextAttemptAt + 1;
    }
    assert.equal(call.state, "failed");
    const ids = new Set(
      f.net.seen.map((seen) => new Headers(seen.init.headers).get("senlo-delivery")),
    );
    assert.equal(ids.size, 1);
    assert.equal(f.net.seen.length, 5);
    await processAutomationCalls(f.t.env, { log: f.log, now: () => clock + 10_000_000 });
    assert.equal(f.net.seen.length, 5, "a failed call is left alone");

    // Retry starts it over, for owners and admins.
    const viewer = await teammate(f, "member");
    assert.equal(
      (await f.post(`/api/mail-filters/calls/${call.id}/retry`, {}, viewer.cookie)).status,
      403,
    );
    // The answer's body is never read.
    f.net.answer(() => new Response("ignored", { status: 200 }));
    const retried = await f.post(`/api/mail-filters/calls/${call.id}/retry`, {});
    assert.equal(retried.status, 200);
    [call] = await f.calls();
    assert.equal(call?.state, "delivered");
    assert.equal(call?.attempts, 1);
    assert.equal(
      (await f.post(`/api/mail-filters/calls/${call!.id}/retry`, {})).status,
      409,
      "only a failed call",
    );

    // A redirect is never followed.
    await f.db.delete(automationCall);
    f.net.answer(
      () => new Response(null, { status: 302, headers: { location: "https://x.example.com" } }),
    );
    await f.deliver();
    [call] = await f.calls();
    assert.equal(call?.state, "failed");
    assert.equal(call?.error, "redirect");
    assert.equal(f.net.seen.length, 7);

    // Old finished calls are pruned.
    assert.deepEqual(await pruneAutomationCalls(f.t.env, Date.now() + 31 * 86_400_000), {
      removed: 1,
    });
  } finally {
    await f.dispose();
  }
});

test("a changed or switched-off automation, or a spam verdict, cancels a waiting call", async () => {
  const f = await setup();
  try {
    const { filter } = await f.create({ endpointUrl: HOOK });
    f.net.answer(() => new Response(null, { status: 500 }));
    const first = await f.deliver();
    const [waiting] = await f.calls();
    assert.equal(waiting?.state, "pending");
    // The address changes before the retry: the old mail is not sent to the new place.
    await f.db
      .update(mailFilter)
      .set({ endpointUrl: "https://elsewhere.example.com/in" })
      .where(eq(mailFilter.id, filter.id));
    await processAutomationCalls(f.t.env, { log: f.log, now: () => waiting!.nextAttemptAt + 1 });
    let [call] = await f.calls();
    assert.equal(call?.state, "cancelled");
    assert.equal(call?.error, "automation_changed");
    assert.equal(f.net.seen.length, 1);

    await f.db.update(mailFilter).set({ endpointUrl: HOOK }).where(eq(mailFilter.id, filter.id));
    await f.db.delete(automationCall);
    await f.deliver();
    [call] = await f.calls();
    assert.equal(call?.state, "pending");
    const [message] = await f.db.select().from(mail).where(eq(mail.id, call!.mailId));
    assert.notEqual(message?.id, first.id);
    await f.db
      .update(mail)
      .set({ folder: "spam", spamVerdict: "spam" })
      .where(eq(mail.id, call!.mailId));
    await processAutomationCalls(f.t.env, { log: f.log, now: () => call!.nextAttemptAt + 1 });
    [call] = await f.calls();
    assert.equal(call?.state, "cancelled");
    assert.equal(call?.error, "message_gone");

    // Switched off: new mail queues nothing.
    await f.db.delete(automationCall);
    await f.db.update(mailFilter).set({ enabled: false }).where(eq(mailFilter.id, filter.id));
    await f.deliver();
    assert.equal((await f.calls()).length, 0);

    // Deleting the message removes its calls.
    await f.db.update(mailFilter).set({ enabled: true }).where(eq(mailFilter.id, filter.id));
    const last = await f.deliver();
    assert.equal((await f.calls()).length, 1);
    await f.db.delete(mail).where(eq(mail.id, last.id));
    assert.equal((await f.calls()).length, 0);
  } finally {
    await f.dispose();
  }
});

test("calls go through the mail job queue when one is bound", async () => {
  const f = await setup();
  try {
    await f.create({ endpointUrl: HOOK });
    const sent: unknown[] = [];
    f.t.env.MAIL_JOBS = {
      async send(body: unknown) {
        sent.push(JSON.parse(JSON.stringify(body)));
        return {};
      },
    } as unknown as NonNullable<AppBindings["MAIL_JOBS"]>;
    await f.deliver();
    const inbound = sent.filter((job) => (job as { kind: string }).kind === "inbound");
    assert.equal(inbound.length, 1);
    assert.equal(f.net.seen.length, 0, "arrival work waits for the consumer");
    const acked: boolean[] = [];
    const consume = (jobs: unknown[]) =>
      consumeMailJobs(
        {
          queue: "senlo-mail-jobs-development",
          metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } },
          messages: jobs.map((body, index) => ({
            id: `m-${index}`,
            timestamp: new Date(),
            body,
            attempts: 1,
            ack() {
              acked.push(true);
            },
            retry() {
              acked.push(false);
            },
          })),
        } as unknown as MessageBatch<unknown>,
        f.t.env,
        f.log,
      );
    await consume(inbound);
    // The arrival hands its call to its own job instead of waiting on the endpoint.
    assert.equal(f.net.seen.length, 0);
    const handed = sent.filter((job) => (job as { kind: string }).kind === "automation_call");
    assert.equal(handed.length, 1);
    await consume(handed);
    assert.deepEqual(acked, [true, true]);
    assert.equal(f.net.seen.length, 1);
    const [call] = await f.calls();
    assert.equal(call?.state, "delivered");
  } finally {
    await f.dispose();
  }
});

test("a restore, an abandoned attempt and a losing arrival run never call again; stuck calls reach the health check", async () => {
  const f = await setup();
  try {
    const { filter } = await f.create({ endpointUrl: HOOK });
    f.net.answer(() => new Response(null, { status: 503 }));
    await f.deliver();
    const second = await f.deliver({ subject: "Invoice 43" });
    const [waiting, sending] = await f.calls();
    assert.ok(waiting && sending);
    assert.equal(waiting.state, "pending");
    await f.db
      .update(automationCall)
      .set({ state: "sending", leaseUntil: Date.now() + 30_000 })
      .where(eq(automationCall.id, sending.id));

    // A message another plan filed (a concurrent run that won) gets no call
    // from this plan, which lost.
    const third = await f.deliver({ subject: "Lunch" });
    assert.equal(third.filterId, null);
    const winner = crypto.randomUUID();
    await f.db.update(mail).set({ filterId: winner }).where(eq(mail.id, third.id));
    const stray = await f.db.batch(
      (await queueAutomationCalls(
        f.db,
        f.orgId,
        third.id,
        filter.id,
        [{ id: filter.id, revision: filter.revision, url: HOOK }],
        Date.now(),
      )) as unknown as [never],
    );
    assert.deepEqual(stray.flat(), []);
    assert.equal((await f.calls()).length, 2);

    // Calls due more than an hour ago, or an hour past their lease, are reported.
    const later = Date.now() + 2 * 60 * 60 * 1000;
    assert.equal((await checkServiceHealth(f.t.env, later)).automationOverdue, 2);

    // A restore settles both: either may have reached the endpoint already.
    const [census] = (
      await f.t.env.DB.prepare(RECONCILE_CENSUS.sql)
        .bind(...RECONCILE_CENSUS.params)
        .all<{ endpoint_calls: number }>()
    ).results;
    assert.equal(census?.endpoint_calls, 2);
    await f.t.env.DB.batch(
      reconcileStatements(Date.now()).map((statement) =>
        f.t.env.DB.prepare(statement.sql).bind(...statement.params),
      ),
    );
    for (const call of await f.calls()) {
      assert.equal(call.state, "cancelled");
      assert.equal(call.error, "restored");
      assert.equal(call.leaseUntil, 0);
    }
    const seen = f.net.seen.length;
    await processAutomationCalls(f.t.env, { log: f.log, now: () => later, fetch: f.net.fetcher });
    assert.equal(f.net.seen.length, seen);
    assert.equal(second.filterId, filter.id);

    // An attempt whose invocation died is claimed again only while attempts remain.
    await f.db
      .update(automationCall)
      .set({ state: "sending", attempts: 5, leaseUntil: 1, error: null })
      .where(eq(automationCall.id, waiting.id));
    await processAutomationCalls(f.t.env, { log: f.log, now: () => later, fetch: f.net.fetcher });
    assert.equal(f.net.seen.length, seen);
    const [gaveUp] = await f.db
      .select()
      .from(automationCall)
      .where(eq(automationCall.id, waiting.id));
    assert.equal(gaveUp?.state, "failed");
    assert.equal(gaveUp?.error, "timeout");
    assert.ok(f.logs.some((record) => record.event === "automation.call_gave_up"));
  } finally {
    await f.dispose();
  }
});
