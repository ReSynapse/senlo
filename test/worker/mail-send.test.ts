import { draftExpected } from "../support/draft.ts";
import { draftSnapshot, sendDraft } from "../../src/core/contracts/mail.ts";
import * as sendContracts from "../../src/core/contracts/mail-send.ts";
import { sendOwnedDraft } from "../../src/worker/mail-send.ts";
import { expireSendAttempts } from "../../src/worker/mail-send-attempts.ts";
import { createNativeEmailCapture } from "../support/native-email.ts";
import { sendInput } from "../support/send.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { enrollFixtureAccountProtection } from "../support/account-protection.ts";
import { registerStorageFailureDiagnostics } from "../support/storage-diagnostics.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  domain,
  domainClaim,
  mail,
  mailbox,
  mailSendAttempt,
  member,
  mailAttachment,
} from "../../src/worker/db/schema/index.ts";

registerStorageFailureDiagnostics();
async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("recipient-owner@example.test"),
      other = await t.signUp("recipient-other@example.test"),
      db = createDb(t.env.DB);
    const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
      t.request(path, {
        cookie,
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const boxes = (await (await call("/api/mailboxes")).json()) as { mailboxes: { id: string }[] };
    const [box] = await db.select().from(mailbox).where(eq(mailbox.id, boxes.mailboxes[0]!.id));
    assert.ok(box);
    const draft = async (overrides: Record<string, unknown> = {}) => {
      const response = await call("/api/mail/drafts", "POST", {
        requestId: crypto.randomUUID(),
        mailboxId: box.id,
        to: "primary@remote.example.test",
        subject: "Recipients",
        text: "A real draft.",
        ...overrides,
      });
      assert.equal(response.status, 201, await response.clone().text());
      return ((await response.json()) as { message: typeof mail.$inferSelect }).message;
    };
    const source = async (overrides: Partial<typeof mail.$inferInsert> = {}) => {
      const [row] = await db
        .insert(mail)
        .values({
          id: crypto.randomUUID(),
          organizationId: box.organizationId,
          mailboxId: box.id,
          from: "author@remote.example.test",
          to: box.address,
          envelopeTo: box.address,
          headerTo: [box.address, "team@remote.example.test"],
          cc: "copy@remote.example.test",
          replyTo: ["replies@remote.example.test"],
          rfcMessageId: "<parent@remote.example.test>",
          inReplyTo: ["<root@remote.example.test>"],
          references: ["<root@remote.example.test>"],
          headersKnown: true,
          source: "inbound",
          subject: "Original",
          text: "Source body",
          receivedAt: new Date().toISOString(),
          ...overrides,
        })
        .returning();
      return row!;
    };
    const withFile = async (id: string) => {
      const response = await call(`/api/mail/${id}/attachments`, "POST", {
        filename: "guard.txt",
        type: "text/plain",
        content: Buffer.from("Guarded bytes").toString("base64"),
      });
      assert.equal(response.status, 201, await response.clone().text());
    };
    const duringFileRead = (action: () => Promise<unknown>) => {
      const bucket = t.env.MAIL_FILES!;
      let pending = true;
      t.env.MAIL_FILES = new Proxy(bucket, {
        get(target, key) {
          if (key === "get")
            return async (...args: Parameters<R2Bucket["get"]>) => {
              const result = await bucket.get(...args);
              if (pending) {
                pending = false;
                await action();
              }
              return result;
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return () => {
        t.env.MAIL_FILES = bucket;
      };
    };
    return { ...t, owner, other, db, box, call, draft, source, withFile, duringFileRead };
  });
}

test("To, CC and BCC are deduplicated into separate delivery fields without leaking BCC into headers", async () => {
  const t = await setup();
  try {
    const draft = await t.draft({
      to: '"Ada, Love" <ADA@remote.example.test>; bob@remote.example.test',
      cc: "BOB@remote.example.test, copy@remote.example.test",
      bcc: "COPY@remote.example.test; hidden@remote.example.test",
    });
    const sent = await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id));
    assert.equal(sent.status, 200, await sent.clone().text());
    const capture = t.outbox.findLast((message) => message.template === "user-message")!;
    assert.deepEqual(capture.toRecipients, ["ada@remote.example.test", "bob@remote.example.test"]);
    assert.deepEqual(capture.cc, ["copy@remote.example.test"]);
    assert.deepEqual(capture.bcc, ["hidden@remote.example.test"]);
    assert.deepEqual(capture.headers, {});
    assert.equal(capture.from, t.box.address);
    const { message } = (await sent.json()) as { message: typeof mail.$inferSelect };
    assert.equal(message.folder, "sent");
    assert.deepEqual(message.headerTo, capture.toRecipients);
    assert.equal(message.cc, capture.cc!.join(", "));
    assert.equal(message.bcc, capture.bcc!.join(", "));
    assert.equal(message.envelopeTo, null);
    assert.equal(message.rfcMessageId, null);
    assert.equal(message.providerMessageId, null);
    assert.equal(
      (await t.call(`/api/mail/${draft.id}`, "GET", undefined, t.other.cookie)).status,
      404,
    );
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id))).status,
      409,
    );
    const discovery = (await (await t.call("/api/agent/mail")).json()) as {
      messages: Record<string, unknown>[];
    };
    assert.ok(!JSON.stringify(discovery).includes("hidden@remote.example.test"));
    assert.ok(!Object.hasOwn(discovery.messages[0]!, "references"));
  } finally {
    await t.dispose();
  }
});

test("partial CC/BCC are saved, but invalid, injected and over-budget recipients cannot send", async () => {
  const t = await setup();
  try {
    const partial = await t.draft({ cc: "copy@", bcc: "unfinished" });
    assert.equal(partial.cc, "copy@");
    assert.equal(partial.bcc, "unfinished");
    assert.equal(
      (await t.call(`/api/mail/${partial.id}/send`, "POST", await sendInput(t, partial.id))).status,
      422,
    );
    const injected = await t.call("/api/mail/drafts", "POST", {
      requestId: crypto.randomUUID(),
      mailboxId: t.box.id,
      cc: "safe@example.test\r\nBcc: stolen@example.test",
    });
    assert.equal(injected.status, 422);
    const many = await t.draft({
      bcc: Array.from({ length: 50 }, (_, at) => `person${at}@remote.example.test`).join(", "),
    });
    assert.equal(
      (await t.call(`/api/mail/${many.id}/send`, "POST", await sendInput(t, many.id))).status,
      422,
    );
    assert.equal(t.outbox.filter((message) => message.template === "user-message").length, 0);
  } finally {
    await t.dispose();
  }
});

test("reply headers derive from the owned source and cannot be replaced by submitted spoofed headers", async () => {
  const t = await setup();
  try {
    const parent = await t.source();
    const draft = await t.draft({
      replyToId: parent.id,
      to: "replies@remote.example.test",
      inReplyTo: ["<spoof@attacker.example.test>"],
      references: ["<spoof@attacker.example.test>"],
    });
    assert.deepEqual(draft.inReplyTo, [parent.rfcMessageId]);
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id))).status,
      200,
    );
    const capture = t.outbox.findLast((message) => message.template === "user-message")!;
    assert.deepEqual(capture.headers, {
      "In-Reply-To": "<parent@remote.example.test>",
      References: "<root@remote.example.test> <parent@remote.example.test>",
    });
    const foreign = await t.call(
      "/api/mail/drafts",
      "POST",
      {
        requestId: crypto.randomUUID(),
        mailboxId: t.box.id,
        replyToId: parent.id,
      },
      t.other.cookie,
    );
    assert.equal(foreign.status, 404);
    const self = await t.draft();
    assert.equal(
      (
        await t.call(`/api/mail/drafts/${self.id}`, "PUT", {
          expected: await draftExpected(t, self.id),
          mailboxId: t.box.id,
          replyToId: self.id,
        })
      ).status,
      422,
    );
  } finally {
    await t.dispose();
  }
});

test("concurrent recipient, parent and thread edits invalidate the exact send snapshot before provider dispatch", async () => {
  const t = await setup();
  try {
    const parent = await t.source();
    for (const changes of [
      { cc: "changed@remote.example.test" },
      { bcc: "changed@remote.example.test" },
      { replyToId: parent.id },
      { references: ["<changed@remote.example.test>"] },
    ]) {
      const draft = await t.draft();
      await t.withFile(draft.id);
      const restore = t.duringFileRead(() =>
        t.db.update(mail).set(changes).where(eq(mail.id, draft.id)),
      );
      try {
        assert.equal(
          (await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id))).status,
          409,
        );
      } finally {
        restore();
      }
      const [row] = await t.db.select().from(mail).where(eq(mail.id, draft.id));
      assert.equal(row!.deliveryState, "idle");
    }
    const reply = await t.draft({ replyToId: parent.id });
    await t.withFile(reply.id);
    const restoreParent = t.duringFileRead(() => t.db.delete(mail).where(eq(mail.id, parent.id)));
    try {
      assert.equal(
        (await t.call(`/api/mail/${reply.id}/send`, "POST", await sendInput(t, reply.id))).status,
        409,
      );
    } finally {
      restoreParent();
    }
    assert.equal(t.outbox.filter((message) => message.template === "user-message").length, 0);
  } finally {
    await t.dispose();
  }
});

async function hosted(t: Awaited<ReturnType<typeof setup>>) {
  t.owner.cookie = await t.verifyEmail("recipient-owner@example.test", t.owner.cookie);
  t.other.cookie = await t.verifyEmail("recipient-other@example.test", t.other.cookie);
  const name = "owned.example.test",
    domainId = crypto.randomUUID();
  await t.db
    .update(mailbox)
    .set({ address: `owner@${name}` })
    .where(eq(mailbox.id, t.box.id));
  await t.db.insert(domain).values({
    id: domainId,
    organizationId: t.box.organizationId,
    name,
    token: crypto.randomUUID(),
    state: "active",
    createdAt: new Date().toISOString(),
  });
  await t.db.insert(domainClaim).values({ name, domainId });
  t.env.APP_ENV = "production";
  t.env.WORKSPACE_OWNER_EMAIL = `owner@${name}`;
  t.env.MAIL_DOMAIN = name;
  // Both principals must pass hosted MFA before delivery/foreign-ID tests can
  // reach their own authority boundaries. Never seed factor/session assurance.
  t.owner.cookie = await enrollFixtureAccountProtection(t, t.owner.cookie, "correct-horse-battery");
  t.other.cookie = await enrollFixtureAccountProtection(t, t.other.cookie, "correct-horse-battery");
  return name;
}

test("hosted sends use current domain claims, first-class recipient fields and separate opaque provider receipts", async () => {
  const t = await setup();
  try {
    await hosted(t);
    const messages: unknown[] = [];
    t.env.EMAIL = {
      send: async (message: unknown) => {
        messages.push(message);
        return { messageId: "opaque-provider-id" };
      },
    } as SendEmail;
    const parent = await t.source();
    const draft = await t.draft({
      to: "a@remote.example.test,b@remote.example.test",
      cc: "c@remote.example.test",
      bcc: "hidden@remote.example.test",
      replyToId: parent.id,
    });
    const response = await t.call(
      `/api/mail/${draft.id}/send`,
      "POST",
      await sendInput(t, draft.id),
    );
    assert.equal(response.status, 200, await response.clone().text());
    const payload = messages[0] as EmailMessageBuilder;
    assert.deepEqual(payload.to, ["a@remote.example.test", "b@remote.example.test"]);
    assert.deepEqual(payload.bcc, ["hidden@remote.example.test"]);
    assert.equal(payload.headers?.Bcc, undefined);
    assert.equal(payload.headers?.["In-Reply-To"], parent.rfcMessageId);
    const { message } = (await response.json()) as { message: typeof mail.$inferSelect };
    assert.equal(message.providerMessageId, "opaque-provider-id");
    assert.equal(message.rfcMessageId, null);
    assert.equal((await t.db.select().from(mail).where(eq(mail.id, draft.id)))[0]!.messageId, null);
  } finally {
    await t.dispose();
  }
});

test("revoking domain ownership during file preparation prevents a hosted send", async () => {
  const t = await setup();
  try {
    await hosted(t);
    let sends = 0;
    t.env.EMAIL = {
      send: async () => {
        sends++;
        return { messageId: "must-not-send" };
      },
    } as SendEmail;
    const draft = await t.draft();
    await t.withFile(draft.id);
    const restore = t.duringFileRead(() =>
      t.db.delete(domainClaim).where(eq(domainClaim.name, "owned.example.test")),
    );
    try {
      assert.equal(
        (await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id))).status,
        409,
      );
    } finally {
      restore();
    }
    assert.equal(sends, 0);
    assert.equal(
      (await t.db.select().from(mail).where(eq(mail.id, draft.id)))[0]!.deliveryState,
      "idle",
    );
  } finally {
    await t.dispose();
  }
});

test("BCC-only delivery never promotes hidden recipients and a returned RFC ID anchors a Sent follow-up", async () => {
  const t = await setup();
  try {
    await hosted(t);
    const messages: EmailMessageBuilder[] = [];
    t.env.EMAIL = {
      send: async (message: EmailMessageBuilder) => {
        messages.push(message);
        return { messageId: `<native-${messages.length}@provider.example.test>` };
      },
    } as SendEmail;
    const draft = await t.draft({ to: "", bcc: "hidden@remote.example.test" });
    const response = await t.call(
      `/api/mail/${draft.id}/send`,
      "POST",
      await sendInput(t, draft.id),
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(messages[0]!.to, []);
    assert.deepEqual(messages[0]!.bcc, ["hidden@remote.example.test"]);
    assert.equal(messages[0]!.headers?.Bcc, undefined);
    const sent = ((await response.json()) as { message: typeof mail.$inferSelect }).message;
    assert.equal(sent.rfcMessageId, "<native-1@provider.example.test>");
    assert.equal(sent.providerMessageId, sent.rfcMessageId);
    const followup = await t.draft({
      to: "explicitly-chosen@remote.example.test",
      replyToId: draft.id,
    });
    assert.equal(
      (await t.call(`/api/mail/${followup.id}/send`, "POST", await sendInput(t, followup.id)))
        .status,
      200,
    );
    assert.equal(messages[1]!.headers?.["In-Reply-To"], sent.rfcMessageId);
    assert.equal(messages[1]!.headers?.References, sent.rfcMessageId);
    assert.deepEqual(messages[1]!.bcc, []);
  } finally {
    await t.dispose();
  }
});

test("an imported external reply draft preserves its thread and Reply-To while editing and sending", async () => {
  const t = await setup();
  try {
    const draft = await t.source({
      source: "import",
      folder: "drafts",
      originFolder: "drafts",
      deliveryState: "idle",
      to: "target@remote.example.test",
      replyToId: null,
      rfcMessageId: "<original-draft@remote.example.test>",
      inReplyTo: ["<parent@remote.example.test>"],
      references: ["<root@remote.example.test>", "<parent@remote.example.test>"],
    });
    const edit = await t.call(`/api/mail/drafts/${draft.id}`, "PUT", {
      expected: await draftExpected(t, draft.id),
      mailboxId: t.box.id,
      to: "target@remote.example.test",
      cc: "copy@remote.example.test",
      bcc: "hidden@remote.example.test",
      subject: "Edited reply",
      text: "Edited safely",
      replyToId: null,
    });
    assert.equal(edit.status, 200, await edit.clone().text());
    const response = await t.call(
      `/api/mail/${draft.id}/send`,
      "POST",
      await sendInput(t, draft.id),
    );
    assert.equal(response.status, 200, await response.clone().text());
    const captured = t.outbox.findLast((message) => message.template === "user-message")!;
    assert.equal(captured.headers?.["In-Reply-To"], "<parent@remote.example.test>");
    assert.equal(
      captured.headers?.References,
      "<root@remote.example.test> <parent@remote.example.test>",
    );
    assert.equal(captured.replyTo, "replies@remote.example.test");
    assert.ok(!JSON.stringify(captured.headers).includes("original-draft"));
  } finally {
    await t.dispose();
  }
});

test("uncertain multi-recipient delivery retains every recipient and cannot be resent", async () => {
  const t = await setup();
  try {
    await hosted(t);
    let sends = 0;
    t.env.EMAIL = {
      send: async () => {
        sends++;
        throw new Error("Receipt lost after possible acceptance");
      },
    } as SendEmail;
    const draft = await t.draft({
      cc: "copy@remote.example.test",
      bcc: "hidden@remote.example.test",
    });
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id))).status,
      200,
    );
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id))).status,
      409,
    );
    const [row] = await t.db.select().from(mail).where(eq(mail.id, draft.id));
    assert.equal(row!.deliveryState, "uncertain");
    assert.equal(row!.cc, "copy@remote.example.test");
    assert.equal(row!.bcc, "hidden@remote.example.test");
    assert.equal(sends, 1);
  } finally {
    await t.dispose();
  }
});

/** Target the owned acceptance settlement, independent of unrelated security batches. */
function positiveReceiptFault(binding: D1Database, intentId: string, when: "before" | "after") {
  const tracked = new WeakMap<
    object,
    { statement: D1PreparedStatement; sql: string; values: unknown[] }
  >();
  let settlements = 0,
    injected = false;
  function wrap(
    statement: D1PreparedStatement,
    query: string,
    values: unknown[] = [],
  ): D1PreparedStatement {
    const proxy = new Proxy(statement, {
      get(target, key) {
        if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args), query, args);
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    tracked.set(proxy, { statement, sql: query, values });
    return proxy;
  }
  const db = new Proxy(binding, {
    get(target, key) {
      if (key === "prepare") return (query: string) => wrap(target.prepare(query), query);
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          const positive = statements.some((statement) => {
            const entry = tracked.get(statement);
            return (
              entry &&
              /^\s*update\s+["`]?mail_send_attempt["`]?\s+set\b/i.test(entry.sql) &&
              entry.sql.includes("late_acceptance_conflict") &&
              entry.sql.includes("provider_message_id") &&
              entry.sql.includes("acceptance_source") &&
              entry.values.includes(intentId)
            );
          });
          if (positive) settlements++;
          if (positive && !injected && when === "before") {
            injected = true;
            throw new Error("Positive receipt write refused before commit");
          }
          const result = await target.batch(
            statements.map((statement) => tracked.get(statement)?.statement ?? statement),
          );
          if (positive && !injected && when === "after") {
            injected = true;
            throw new Error("Committed positive receipt result was lost");
          }
          return result;
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db, wasInjected: () => injected, settlementAttempts: () => settlements };
}

test("a lost database receipt after provider acceptance preserves the committed Sent state and cannot resend", async () => {
  const t = await setup();
  try {
    await hosted(t);
    let sends = 0;
    t.env.EMAIL = {
      send: async () => {
        sends++;
        return { messageId: "<accepted@provider.example.test>" };
      },
    } as SendEmail;
    const draft = await t.draft({ bcc: "hidden@remote.example.test" });
    const input = await sendInput(t, draft.id);
    const fault = positiveReceiptFault(t.env.DB, input.intentId, "after");
    t.env.DB = fault.db;
    const result = await t.call(`/api/mail/${draft.id}/send`, "POST", input);
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal(fault.wasInjected(), true);
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id))).status,
      409,
    );
    const [row] = await t.db.select().from(mail).where(eq(mail.id, draft.id));
    assert.equal(row!.deliveryState, "sent");
    assert.equal(row!.providerMessageId, "<accepted@provider.example.test>");
    assert.equal(row!.rfcMessageId, row!.providerMessageId);
    assert.equal(row!.bcc, "hidden@remote.example.test");
    assert.equal(sends, 1);
    assert.equal(fault.settlementAttempts(), 1);
  } finally {
    await t.dispose();
  }
});

function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/** A refused/failed request can finish before the test provider is reached.
 * Observe that outcome rather than waiting forever on an unentered fake. */
async function waitForProviderEntry(entered: Promise<void>, request: Promise<Response>) {
  await Promise.race([
    entered,
    request.then((response) => {
      assert.fail(`Send settled before provider entry (HTTP ${response.status}).`);
    }),
  ]);
}
async function actor(t: Awaited<ReturnType<typeof setup>>) {
  const [membership] = await t.db
    .select()
    .from(member)
    .where(eq(member.organizationId, t.box.organizationId));
  assert.ok(membership);
  return { id: membership.userId, emailVerified: true };
}
test("a human send requires its observed revision and concurrent intent replays dispatch once", async (context) => {
  const t = await setup(),
    entered = held<void>(),
    receipt = held<{ messageId: string }>();
  let first: Promise<Response> | undefined;
  try {
    await hosted(t);
    let sends = 0;
    t.env.EMAIL = {
      send: async () => {
        sends++;
        entered.resolve();
        return receipt.promise;
      },
    } as SendEmail;
    const draft = await t.draft({ bcc: "private@remote.example.test" }),
      input = await sendInput(t, draft.id),
      path = `/api/mail/${draft.id}/send`;
    assert.equal((await t.call(path, "POST", {})).status, 422);
    assert.equal(
      (await t.call(path, "POST", { ...input, revision: input.revision + 1 })).status,
      409,
    );
    first = t.call(path, "POST", input);
    await waitForProviderEntry(entered.promise, first);
    const second = sendContracts.getSendAttempt.response.parse(
      await (await t.call(path, "POST", input)).json(),
    );
    assert.equal(second.attempt.state, "sending");
    assert.equal(
      (await t.call(path, "POST", { ...input, intentId: crypto.randomUUID() })).status,
      409,
    );
    assert.equal(sends, 1);
    receipt.resolve({ messageId: "<one@provider.example.test>" });
    const accepted = sendContracts.getSendAttempt.response.parse(await (await first).json());
    assert.equal(accepted.attempt.state, "accepted");
    const replay = await t.call(path, "POST", input);
    assert.equal(replay.status, 200);
    assert.equal(sends, 1);
    const read = await t.call(`/api/mail-send-attempts/${input.intentId}`);
    const visible = JSON.stringify(await read.json());
    assert.equal(visible.includes("attemptToken"), false);
    assert.equal(visible.includes("organizationId"), false);
    assert.equal(
      (await t.call(`/api/mail-send-attempts/${input.intentId}`, "GET", undefined, t.other.cookie))
        .status,
      404,
    );
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/send-attempts`, "GET", undefined, t.other.cookie))
        .status,
      404,
    );
    const history = sendContracts.listSendAttempts.response.parse(
      await (await t.call(`/api/mail/${draft.id}/send-attempts`)).json(),
    );
    assert.equal(history.attempts.length, 1);
    assert.equal(history.attempts[0]!.snapshot.revision, input.revision);
    assert.equal(history.attempts[0]!.snapshot.bcc, "private@remote.example.test");
  } catch (error) {
    // createTestApp's logger redacts before retaining these records. Preserve
    // bounded failure evidence without printing request bodies or credentials.
    for (const record of t.logs.filter((item) => item.level === "error").slice(-3))
      context.diagnostic(JSON.stringify(record));
    throw error;
  } finally {
    receipt.resolve({ messageId: "<cleanup@provider.example.test>" });
    if (first) await Promise.allSettled([first]);
    await t.dispose();
  }
});

test("a lost claim receipt never dispatches and lease expiration permits explicit truthful operator review", async () => {
  const t = await setup();
  try {
    const draft = await t.draft(),
      input = await sendInput(t, draft.id),
      binding = t.env.DB;
    let lost = false;
    t.env.DB = new Proxy(binding, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            const result = await target.batch(statements);
            if (!lost) {
              lost = true;
              throw new Error("Claim committed; response lost");
            }
            return result;
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const pending = sendContracts.getSendAttempt.response.parse(
      await (await t.call(`/api/mail/${draft.id}/send`, "POST", input)).json(),
    );
    assert.equal(pending.attempt.state, "sending");
    assert.equal(t.outbox.filter((value) => value.template === "user-message").length, 0);
    await expireSendAttempts(t.env, { now: Date.now() + 6 * 60 * 1000 });
    const unknown = sendContracts.getSendAttempt.response.parse(
      await (await t.call(`/api/mail-send-attempts/${input.intentId}`)).json(),
    );
    assert.equal(unknown.attempt.state, "unknown");
    assert.equal(unknown.message!.deliveryState, "uncertain");
    const reviewed = sendContracts.reviewSendAttempt.response.parse(
      await (
        await t.call(`/api/mail-send-attempts/${input.intentId}/review`, "POST", {
          revision: unknown.attempt.revision,
          outcome: "accepted",
        })
      ).json(),
    );
    assert.equal(reviewed.attempt.acceptanceSource, "operator");
    assert.equal(reviewed.attempt.providerMessageId, null);
    assert.equal(reviewed.attempt.rfcMessageId, null);
    assert.equal(reviewed.message!.folder, "sent");
    assert.equal(
      (
        await t.call(`/api/mail-send-attempts/${input.intentId}/review`, "POST", {
          revision: unknown.attempt.revision,
          outcome: "not_accepted",
        })
      ).status,
      409,
    );
    assert.equal(
      (await expireSendAttempts(t.env, { now: Date.now() + 10 * 60 * 1000 })).processed,
      0,
    );
    assert.equal((await t.call(`/api/mail/${draft.id}/send`, "POST", input)).status, 200);
    assert.equal(t.outbox.filter((value) => value.template === "user-message").length, 0);
  } finally {
    await t.dispose();
  }
});

test("late acceptance after non-acceptance review is retained as conflict without sending edited content or overwriting it", async () => {
  const t = await setup(),
    provider = held<{ messageId: string }>(),
    tasks: Promise<unknown>[] = [];
  try {
    await hosted(t);
    let sends = 0;
    t.env.EMAIL = {
      send: async () => {
        sends++;
        return provider.promise;
      },
    } as SendEmail;
    const draft = await t.draft({
        cc: "copy@remote.example.test",
        bcc: "hidden@remote.example.test",
      }),
      input = await sendInput(t, draft.id),
      who = await actor(t);
    const result = await sendOwnedDraft(
      t.env,
      t.db,
      t.box.organizationId,
      draft.id,
      who,
      { provider: "test", send: async () => {} },
      input,
      { timeoutMs: 5, waitUntil: (task) => tasks.push(task) },
    );
    assert.equal(result.attempt.state, "unknown");
    assert.equal(result.attempt.reason, "provider_timeout");
    const reviewed = sendContracts.reviewSendAttempt.response.parse(
      await (
        await t.call(`/api/mail-send-attempts/${input.intentId}/review`, "POST", {
          revision: result.attempt.revision,
          outcome: "not_accepted",
        })
      ).json(),
    );
    assert.equal(reviewed.message!.deliveryState, "idle");
    assert.ok(reviewed.message!.sendRevision > input.revision);
    assert.equal(
      (
        await t.call(`/api/mail/${draft.id}/send`, "POST", {
          intentId: crypto.randomUUID(),
          revision: input.revision,
        })
      ).status,
      409,
    );
    const replay = sendContracts.getSendAttempt.response.parse(
      await (await t.call(`/api/mail/${draft.id}/send`, "POST", input)).json(),
    );
    assert.equal(replay.attempt.state, "not_accepted");
    assert.equal(sends, 1);
    await t.call(`/api/mail/drafts/${draft.id}`, "PUT", {
      expected: await draftExpected(t, draft.id),
      mailboxId: draft.mailboxId,
      to: "new@remote.example.test",
      subject: "Edited after review",
      text: "New text",
    });
    provider.resolve({ messageId: "<late@provider.example.test>" });
    await Promise.all(tasks);
    const conflict = sendContracts.getSendAttempt.response.parse(
      await (await t.call(`/api/mail-send-attempts/${input.intentId}`)).json(),
    );
    assert.equal(conflict.attempt.state, "conflict");
    assert.equal(conflict.attempt.reviewOutcome, "not_accepted");
    assert.equal(conflict.attempt.providerMessageId, "<late@provider.example.test>");
    assert.equal(conflict.attempt.canReviewNotAccepted, false);
    assert.equal(conflict.message!.text, "New text");
    assert.equal(conflict.message!.folder, "drafts");
    assert.equal(conflict.message!.activeSendAttemptId, null);
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id))).status,
      409,
    );
    const acknowledged = sendContracts.reviewSendAttempt.response.parse(
      await (
        await t.call(`/api/mail-send-attempts/${input.intentId}/review`, "POST", {
          revision: conflict.attempt.revision,
          outcome: "accepted",
        })
      ).json(),
    );
    assert.equal(acknowledged.attempt.acceptanceSource, "provider");
    assert.equal(acknowledged.message!.folder, "drafts");
    assert.equal(acknowledged.message!.text, "New text");
    t.env.EMAIL = {
      send: async () => {
        sends++;
        return { messageId: "opaque-second" };
      },
    } as SendEmail;
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id))).status,
      200,
    );
    assert.equal(sends, 2);
  } finally {
    provider.resolve({ messageId: "<cleanup@provider.example.test>" });
    await Promise.all(tasks);
    await t.dispose();
  }
});

test("identical draft saves and attachment changes invalidate never-claimed old send intents", async () => {
  const t = await setup();
  try {
    const draft = await t.draft(),
      input = await sendInput(t, draft.id);
    await t.withFile(draft.id);
    const files = await t.db
      .select()
      .from(mailAttachment)
      .where(eq(mailAttachment.mailId, draft.id));
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/attachments/${files[0]!.id}`, "DELETE")).status,
      200,
    );
    await t.call(`/api/mail/drafts/${draft.id}`, "PUT", {
      expected: await draftExpected(t, draft.id),
      mailboxId: draft.mailboxId,
      to: draft.to,
      subject: draft.subject,
      text: draft.text,
    });
    const [current] = await t.db.select().from(mail).where(eq(mail.id, draft.id));
    assert.equal(current!.sendRevision, input.revision + 3);
    assert.equal((await t.call(`/api/mail/${draft.id}/send`, "POST", input)).status, 409);
    assert.equal((await t.db.select().from(mailSendAttempt)).length, 0);
    assert.equal(t.outbox.filter((value) => value.template === "user-message").length, 0);
  } finally {
    await t.dispose();
  }
});

for (const revoke of ["membership"] as const) {
  test(`revoking current ${revoke} during preparation prevents provider dispatch`, async () => {
    const t = await setup();
    try {
      await hosted(t);
      let sends = 0;
      t.env.EMAIL = {
        send: async () => {
          sends++;
          return { messageId: "must-not-send" };
        },
      } as SendEmail;
      const who = await actor(t),
        draft = await t.draft();
      await t.withFile(draft.id);
      const input = await sendInput(t, draft.id);
      const restore = t.duringFileRead(() => t.db.delete(member).where(eq(member.userId, who.id)));
      try {
        assert.equal((await t.call(`/api/mail/${draft.id}/send`, "POST", input)).status, 409);
      } finally {
        restore();
      }
      assert.equal(sends, 0);
      assert.equal((await t.db.select().from(mailSendAttempt)).length, 0);
    } finally {
      await t.dispose();
    }
  });
}

test("legacy/restored adoption and review require current administration, retain truthful unknown time, and survive sender revocation", async () => {
  const t = await setup();
  try {
    const who = await actor(t),
      draft = await t.source({
        folder: "drafts",
        originFolder: "drafts",
        source: "import",
        deliveryState: "uncertain",
      }),
      input = { intentId: crypto.randomUUID() };
    await t.db.update(member).set({ role: "member" }).where(eq(member.userId, who.id));
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/send-attempts/adopt`, "POST", input)).status,
      403,
    );
    await t.db.update(member).set({ role: "owner" }).where(eq(member.userId, who.id));
    const adopted = sendContracts.adoptUnknownSendAttempt.response.parse(
      await (await t.call(`/api/mail/${draft.id}/send-attempts/adopt`, "POST", input)).json(),
    );
    assert.equal(adopted.attempt.origin, "restored");
    assert.equal(adopted.attempt.startedAt, null);
    assert.equal(adopted.attempt.providerMessageId, null);
    assert.equal(adopted.message!.deliveryState, "uncertain");
    assert.equal(
      (await t.call(`/api/mail/${draft.id}/send-attempts/adopt`, "POST", input)).status,
      200,
    );
    assert.equal(
      (
        await t.call(`/api/mail/${draft.id}/send-attempts/adopt`, "POST", {
          intentId: crypto.randomUUID(),
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await t.call(
          `/api/mail-send-attempts/${input.intentId}/review`,
          "POST",
          { revision: adopted.attempt.revision, outcome: "not_accepted" },
          t.other.cookie,
        )
      ).status,
      404,
    );
    await t.db
      .update(mailbox)
      .set({ address: "revoked@unclaimed.example.test" })
      .where(eq(mailbox.id, t.box.id));
    const reviewed = sendContracts.reviewSendAttempt.response.parse(
      await (
        await t.call(`/api/mail-send-attempts/${input.intentId}/review`, "POST", {
          revision: adopted.attempt.revision,
          outcome: "not_accepted",
        })
      ).json(),
    );
    assert.equal(reviewed.attempt.state, "not_accepted");
    assert.equal(reviewed.message!.deliveryState, "idle");
    const binding = t.env.DB,
      next = await t.source({
        folder: "drafts",
        originFolder: "drafts",
        deliveryState: "uncertain",
      });
    const pending = sendContracts.adoptUnknownSendAttempt.response.parse(
      await (
        await t.call(`/api/mail/${next.id}/send-attempts/adopt`, "POST", {
          intentId: crypto.randomUUID(),
        })
      ).json(),
    );
    let revoked = false;
    t.env.DB = new Proxy(binding, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            if (!revoked) {
              revoked = true;
              await t.db.update(member).set({ role: "member" }).where(eq(member.userId, who.id));
            }
            return target.batch(statements);
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    assert.equal(
      (
        await t.call(`/api/mail-send-attempts/${pending.attempt.id}/review`, "POST", {
          revision: pending.attempt.revision,
          outcome: "not_accepted",
        })
      ).status,
      409,
    );
    assert.equal(
      (await t.db.select().from(mail).where(eq(mail.id, next.id)))[0]!.deliveryState,
      "uncertain",
    );
    assert.equal(t.outbox.filter((value) => value.template === "user-message").length, 0);
  } finally {
    await t.dispose();
  }
});

test("a refused positive receipt write is reconciled and retried without another provider request", async () => {
  const t = await setup();
  try {
    await hosted(t);
    let sends = 0;
    t.env.EMAIL = {
      send: async () => {
        sends++;
        return { messageId: "<durable@provider.example.test>" };
      },
    } as SendEmail;
    const draft = await t.draft(),
      input = await sendInput(t, draft.id);
    const fault = positiveReceiptFault(t.env.DB, input.intentId, "before");
    t.env.DB = fault.db;
    const result = sendContracts.getSendAttempt.response.parse(
      await (await t.call(`/api/mail/${draft.id}/send`, "POST", input)).json(),
    );
    assert.equal(result.attempt.state, "accepted");
    assert.equal(result.attempt.providerMessageId, "<durable@provider.example.test>");
    assert.equal(result.message!.folder, "sent");
    assert.equal(sends, 1);
    assert.equal(fault.wasInjected(), true);
    // One refused positive write plus its safe receipt-only retry.
    assert.equal(fault.settlementAttempts(), 2);
  } finally {
    await t.dispose();
  }
});

test("a late old provider completion cannot settle a newer human attempt or be hidden by its receipt", async () => {
  const t = await setup(),
    first = held<{ messageId: string }>(),
    second = held<{ messageId: string }>(),
    tasks: Promise<unknown>[] = [];
  try {
    await hosted(t);
    let sends = 0;
    t.env.EMAIL = {
      send: async () => (++sends === 1 ? first.promise : second.promise),
    } as SendEmail;
    const draft = await t.draft(),
      who = await actor(t),
      input = await sendInput(t, draft.id);
    const one = await sendOwnedDraft(
      t.env,
      t.db,
      t.box.organizationId,
      draft.id,
      who,
      { provider: "test", send: async () => {} },
      input,
      { timeoutMs: 5, waitUntil: (task) => tasks.push(task) },
    );
    await t.call(`/api/mail-send-attempts/${input.intentId}/review`, "POST", {
      revision: one.attempt.revision,
      outcome: "not_accepted",
    });
    await t.call(`/api/mail/drafts/${draft.id}`, "PUT", {
      expected: await draftExpected(t, draft.id),
      mailboxId: draft.mailboxId,
      to: draft.to,
      subject: "Second intended message",
      text: "Second body",
    });
    const next = await sendInput(t, draft.id);
    const two = await sendOwnedDraft(
      t.env,
      t.db,
      t.box.organizationId,
      draft.id,
      who,
      { provider: "test", send: async () => {} },
      next,
      { timeoutMs: 5, waitUntil: (task) => tasks.push(task) },
    );
    assert.equal(two.attempt.state, "unknown");
    first.resolve({ messageId: "<old@provider.example.test>" });
    await tasks[0];
    const conflict = sendContracts.getSendAttempt.response.parse(
      await (await t.call(`/api/mail-send-attempts/${input.intentId}`)).json(),
    );
    assert.equal(conflict.attempt.state, "conflict");
    assert.equal(conflict.message!.activeSendAttemptId, next.intentId);
    assert.equal(conflict.message!.deliveryState, "uncertain");
    assert.equal(conflict.message!.providerMessageId, null);
    await t.call(`/api/mail-send-attempts/${input.intentId}/review`, "POST", {
      revision: conflict.attempt.revision,
      outcome: "accepted",
    });
    const current = (await t.db.select().from(mail).where(eq(mail.id, draft.id)))[0]!;
    assert.equal(current.deliveryState, "uncertain");
    assert.equal(current.text, "Second body");
    second.resolve({ messageId: "<new@provider.example.test>" });
    await Promise.all(tasks);
    const done = (await t.db.select().from(mail).where(eq(mail.id, draft.id)))[0]!;
    assert.equal(done.activeSendAttemptId, next.intentId);
    assert.equal(done.providerMessageId, "<new@provider.example.test>");
    assert.equal(done.folder, "sent");
    assert.equal(sends, 2);
  } finally {
    first.resolve({ messageId: "<cleanup-old@provider.example.test>" });
    second.resolve({ messageId: "<cleanup-new@provider.example.test>" });
    await Promise.all(tasks);
    await t.dispose();
  }
});

test("an explicit provider size refusal preserves the editable draft and replays its receipt", async () => {
  const t = await setup();
  try {
    await hosted(t);
    let calls = 0;
    t.env.EMAIL = {
      async send() {
        calls++;
        throw Object.assign(new Error("provider limit"), { code: "E_CONTENT_TOO_LARGE" });
      },
    } as SendEmail;
    const draft = await t.draft();
    await t.withFile(draft.id);
    const path = "/api/mail/" + draft.id;
    const input = await sendInput(t, draft.id);
    for (let i = 0; i < 2; i++) {
      const response = await t.call(path + "/send", "POST", input);
      assert.equal(response.status, 200);
      const receipt = sendDraft.response.parse(await response.json());
      assert.equal(receipt.attempt.state, "not_accepted");
      assert.equal(receipt.attempt.reason, "provider_attachment_limit");
      assert.equal(receipt.message.deliveryState, "idle");
    }
    const { attachments } = (await (await t.call(path + "/attachments")).json()) as {
      attachments: { id: string }[];
    };
    assert.equal(attachments.length, 1);
    assert.equal((await t.call(path + "/attachments/" + attachments[0]!.id, "DELETE")).status, 200);
    assert.equal(calls, 1);
  } finally {
    await t.dispose();
  }
});

test("human signature logos preserve plain text and are bound to the selected mailbox and reviewed draft", async () => {
  const t = await setup();
  try {
    await hosted(t);
    const native = await createNativeEmailCapture();
    try {
      t.env.EMAIL = native.binding;
      const settings = `/api/mailbox-settings/${t.box.id}/signature`;
      const signature = "Alex & Team\n<Friendly sender>";
      const signatureLogoUrl = "https://images.example.test/logo.png?a=1&b=2";
      assert.equal((await t.call(settings, "PUT", { signature, signatureLogoUrl })).status, 200);
      const text = `Hello <there> & welcome!\nSecond line.\n\n-- \n${signature}`;
      const to = "owner@example.test";
      const draftPath = "/api/mail/drafts";
      for (const input of [
        { text, signatureLogoUrl: "https://different.example.test/pixel.png" },
        { text: "The signature was edited.", signatureLogoUrl },
      ]) {
        const refused = await t.call(draftPath, "POST", {
          ...input,
          requestId: crypto.randomUUID(),
          mailboxId: t.box.id,
          to,
        });
        assert.equal(refused.status, 409);
      }
      const signed = await t.draft({ to, text, signatureLogoUrl });
      assert.equal(signed.signatureLogoUrl, signatureLogoUrl);
      const unsigned = await t.draft({ to, text, signatureLogoUrl });
      const edit = await t.call(`${draftPath}/${unsigned.id}`, "PUT", {
        ...draftSnapshot(unsigned),
        signatureLogoUrl: null,
        expected: draftSnapshot(unsigned),
      });
      assert.equal(edit.status, 200, await edit.clone().text());
      assert.equal(
        ((await edit.json()) as { message: typeof mail.$inferSelect }).message.signatureLogoUrl,
        null,
      );
      assert.equal(
        (await t.call(settings, "PUT", { signature, signatureLogoUrl: null })).status,
        200,
      );
      for (const id of [signed.id, unsigned.id]) {
        const sent = await t.call(`/api/mail/${id}/send`, "POST", await sendInput(t, id));
        assert.equal(sent.status, 200, await sent.clone().text());
      }
      const [htmlMail, plainMail] = native.messages;
      assert.equal(htmlMail!.text, text);
      assert.match(htmlMail!.html!, /Hello &lt;there&gt; &amp; welcome!<br>Second line\./);
      assert.match(
        htmlMail!.html!,
        /src="https:\/\/images\.example\.test\/logo\.png\?a=1&amp;b=2"/,
      );
      assert.match(
        htmlMail!.html!,
        /<td [^>]*bgcolor="#101828"[^>]*><img [^>]*width="56"[^>]*><\/td><\/tr><\/table><\/td><td[^>]*>Alex &amp; Team<br>&lt;Friendly sender&gt;<\/td><\/tr><\/table>/,
      );
      assert.equal((htmlMail!.html!.match(/<img /g) ?? []).length, 1);
      assert.equal(plainMail!.text, text);
      assert.equal(plainMail!.html, undefined);
    } finally {
      await native.dispose();
    }
  } finally {
    await t.dispose();
  }
});

test("hosted human send passes exact private file bytes through the actual native SDK once", async () => {
  const t = await setup();
  try {
    const native = await createNativeEmailCapture();
    try {
      await hosted(t);
      t.env.EMAIL = native.binding;
      const draft = await t.draft({ to: "owner@example.test" });
      const files = [
        {
          filename: "large.bin",
          type: "application/octet-stream",
          bytes: Buffer.alloc(4 * 1024 * 1024, 29),
        },
        {
          filename: "bytes.bin",
          type: "application/octet-stream",
          bytes: Buffer.from([0, 1, 127, 128, 255, 254, 10, 13]),
        },
      ];
      const uploaded: { id: string; content: string }[] = [];
      for (const file of files) {
        const content = file.bytes.toString("base64");
        const response = await t.call(`/api/mail/${draft.id}/attachments`, "POST", {
          filename: file.filename,
          type: file.type,
          content,
        });
        assert.equal(response.status, 201, await response.clone().text());
        const { attachment } = (await response.json()) as { attachment: { id: string } };
        uploaded.push({ id: attachment.id, content });
      }
      const intent = await sendInput(t, draft.id);
      const response = await t.call(`/api/mail/${draft.id}/send`, "POST", intent);
      assert.equal(response.status, 200, await response.clone().text());
      const payload = native.messages[0]!.attachments!;
      for (const [index, file] of payload.entries()) {
        assert.ok(file.content instanceof ArrayBuffer);
        assert.deepEqual(Buffer.from(file.content), files[index]!.bytes);
        assert.equal(file.filename, files[index]!.filename);
        assert.equal(file.type, files[index]!.type);
        assert.equal(file.disposition, "attachment");
      }
      assert.deepEqual(
        (await native.files(2)).map((bytes) => bytes.toString("hex")).sort(),
        files.map((file) => file.bytes.toString("hex")).sort(),
      );
      for (const file of uploaded) {
        const download = await t.call(`/api/mail/${draft.id}/attachments/${file.id}`);
        assert.equal(download.status, 200);
        assert.equal(((await download.json()) as { content: string }).content, file.content);
      }
      const replay = await t.call(`/api/mail/${draft.id}/send`, "POST", intent);
      assert.equal(replay.status, 200, await replay.clone().text());
      assert.equal(((await replay.json()) as { message: { id: string } }).message.id, draft.id);
      assert.equal(native.messages.length, 1);
    } finally {
      await native.dispose();
    }
  } finally {
    await t.dispose();
  }
});
