import assert from "node:assert/strict";
import { test } from "node:test";
import { HTTPException } from "hono/http-exception";
import { createTestApp } from "../support/app.ts";
import { receiveEmail, receiveInbound } from "../../src/worker/inbound.ts";
import { createLogger, type LogFields } from "../../src/worker/observability/log.ts";
import type { AppBindings } from "../../src/worker/env.ts";

const SUBJECT = "Private subject 5521",
  BODY = "secret-body-marker-7781";

function incoming(to: string) {
  const bytes = new TextEncoder().encode(
    [
      "From: Private Sender <private.sender@remote.example.test>",
      `To: ${to}`,
      `Subject: ${SUBJECT}`,
      "Message-ID: <inbound-failure@remote.example.test>",
      "Content-Type: text/plain; charset=utf-8",
      "",
      BODY,
      "",
    ].join("\r\n"),
  );
  let rejected: string | null = null;
  const message = {
    from: "private.sender@remote.example.test",
    to,
    rawSize: bytes.length,
    raw: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    headers: new Headers(),
    setReject(reason: string) {
      rejected = reason;
    },
    forward: async () => ({ messageId: "unused" }),
    reply: async () => ({ messageId: "unused" }),
  } satisfies ForwardableEmailMessage;
  return { message, rejected: () => rejected };
}

/** Every statement that binds the parsed body fails like a D1 outage. */
function failingBodyQueries(db: D1Database): D1Database {
  const fail = async () => {
    throw new Error("D1_ERROR: simulated storage outage");
  };
  const failing: Record<string, unknown> = { all: fail, raw: fail, first: fail, run: fail };
  failing.bind = () => failing;
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare")
        return (sql: string) =>
          /"mail"\."body"/.test(sql)
            ? (failing as unknown as D1PreparedStatement)
            : target.prepare(sql);
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("a failing inbound query surfaces no bound mail content in the thrown error or logs", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("inbound-failure-owner@example.test");
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { address: string }[] };
    const address = mailboxes[0]!.address;
    const env: AppBindings = { ...t.env, DB: failingBodyQueries(t.env.DB) };

    // The hazard is real: Drizzle embeds bound values in its query error.
    const direct = incoming(address);
    const raw = await receiveInbound(direct.message, env, { waitUntil() {} }).catch(
      (error: unknown) => error,
    );
    assert.ok(raw instanceof Error);
    assert.match(String(raw.message), new RegExp(BODY));

    const records: LogFields[] = [];
    const log = createLogger({}, { minLevel: "debug", sink: (_, record) => records.push(record) });
    const handled = incoming(address);
    const thrown = await receiveEmail(handled.message, env, { waitUntil() {} }, log).catch(
      (error: unknown) => error,
    );
    assert.ok(thrown instanceof Error);
    assert.equal(thrown.message, "Incoming mail could not be stored. Retry delivery.");
    assert.equal(thrown.cause, undefined);
    // A temporary failure, never a permanent rejection of unstored mail.
    assert.equal(handled.rejected(), null);
    const evidence = JSON.stringify([thrown.message, thrown.stack, records]);
    for (const secret of [BODY, SUBJECT, "private.sender", "params:", "Failed query"])
      assert.equal(evidence.includes(secret), false, secret);
    assert.deepEqual(
      records.map((record) => [record.level, record.event, record.outcome, record.causeName]),
      [["error", "mail.inbound_failed", "failed", "Error"]],
    );
    assert.equal(Object.hasOwn(records[0]!, "message"), false);
  } finally {
    await t.dispose();
  }
});

test("recovery mode stays a content-free temporary 503 and logs a warning", async () => {
  const t = await createTestApp();
  try {
    const records: LogFields[] = [];
    const log = createLogger({}, { sink: (_, record) => records.push(record) });
    const handled = incoming("nobody@senlo.me");
    const thrown = await receiveEmail(
      handled.message,
      { ...t.env, SERVICE_MODE: "recovery" },
      { waitUntil() {} },
      log,
    ).catch((error: unknown) => error);
    assert.ok(thrown instanceof HTTPException);
    assert.equal(thrown.status, 503);
    assert.equal(handled.rejected(), null);
    assert.deepEqual(
      records.map((record) => [record.level, record.event, record.outcome]),
      [["warn", "mail.inbound_failed", "unavailable"]],
    );
  } finally {
    await t.dispose();
  }
});

test("a stored arrival logs one content-free inbound record", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("inbound-success-owner@example.test");
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { address: string }[] };
    const records: LogFields[] = [];
    const log = createLogger({}, { sink: (_, record) => records.push(record) });
    await receiveEmail(incoming(mailboxes[0]!.address).message, t.env, { waitUntil() {} }, log);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.event, "mail.inbound");
    assert.equal(records[0]!.outcome, "retained");
    assert.equal(typeof records[0]!.mailId, "string");
    const text = JSON.stringify(records);
    for (const secret of [BODY, SUBJECT, "private.sender", mailboxes[0]!.address])
      assert.equal(text.includes(secret), false, secret);
  } finally {
    await t.dispose();
  }
});
