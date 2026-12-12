import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { createTestApp } from "../support/app.ts";
import { sendInput } from "../support/send.ts";
import { forwardConditionsSchema } from "../../src/core/contracts/mail-forwarding.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { forwardDestination, forwardRule, mailbox } from "../../src/worker/db/schema/index.ts";
import { eq } from "drizzle-orm";
import type { AppBindings } from "../../src/worker/env.ts";
import { notionFixture, notionGrant } from "../support/notion.ts";
import {
  atLeast,
  dataClasses,
  dataClassOf,
  objectClassOf,
  type DataClass,
} from "../../src/worker/db/data-classes.ts";
import { receiveEmail } from "../../src/worker/inbound.ts";
import { refreshNotionAccess } from "../../src/worker/notion-access.ts";

// Recognisable values planted through real flows. Each must stay out of logs
// and may only be stored in columns declared at or above its class; secrets
// may not be stored in plaintext at all (docs/suite-security.md#data-classes).
const canary = {
  owner: "canary.owner.5813@example.test",
  recipient: "canary.recipient.5813@remote.example.test",
  sender: "canary.sender.5813@remote.example.test",
  draftSubject: "Canary draft subject 5813",
  draftBody: "canary-draft-body-5813",
  inboundSubject: "Canary inbound subject 5813",
  inboundBody: "canary-inbound-body-5813",
  filename: "canary-file-5813.pdf",
  ownerName: "Canary Ownername Qzx",
  senderName: "Canary Sendername Qzx",
  forwardTo: "canary.forward.5813@archive.example.test",
  invitationId: "canaryInvite5813",
  clientIp: "198.51.100.58",
} as const;
const floors: Record<keyof typeof canary, DataClass> = {
  owner: "P2",
  recipient: "P2",
  sender: "P2",
  draftSubject: "P3",
  draftBody: "P3",
  inboundSubject: "P3",
  inboundBody: "P3",
  filename: "P3",
  ownerName: "P2",
  senderName: "P2",
  forwardTo: "P2",
  invitationId: "P2",
  clientIp: "P2",
};

/** A provider error shaped like real SDKs': the status, plus the response or
 * request body echoed into `message`. */
class ProviderError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`Provider returned ${status}: ${body}`);
    this.name = "ProviderError";
  }
}

/** Everything written to console.* while the test runs: dependencies (Better
 * Auth, PostalMime, Drizzle) and default loggers bypass the captured sink. */
function captureConsole(context: import("node:test").TestContext) {
  const printed: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug", "trace"] as const)
    context.mock.method(console, level, (...args: unknown[]) => {
      printed.push(args.map((arg) => inspect(arg, { depth: 8 })).join(" "));
    });
  return printed;
}

/** Every stored cell that contains one of the given values, by table and column. */
async function storedCells(db: D1Database, values: readonly string[]) {
  const found: { table: string; column: string; value: string }[] = [];
  for (const table of Object.keys(dataClasses)) {
    const { results } = await db.prepare(`SELECT * FROM "${table}"`).all<Record<string, unknown>>();
    for (const row of results)
      for (const [column, cell] of Object.entries(row)) {
        if (cell === null || cell === undefined) continue;
        const text =
          cell instanceof ArrayBuffer ? new TextDecoder().decode(cell) : String(cell as string);
        for (const value of values) if (text.includes(value)) found.push({ table, column, value });
      }
  }
  return found;
}

/** Every R2 object key, and each object holding one of the given values. */
async function storedObjects(bucket: R2Bucket, values: readonly string[]) {
  const found: { key: string; value: string }[] = [];
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ cursor });
    for (const object of page.objects) {
      keys.push(object.key);
      const text = await (await bucket.get(object.key))!.text();
      for (const value of values) if (text.includes(value)) found.push({ key: object.key, value });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return { keys, found };
}

function inbound(to: string) {
  const bytes = new TextEncoder().encode(
    [
      `From: ${canary.senderName} <${canary.sender}>`,
      `To: ${to}`,
      `Subject: ${canary.inboundSubject}`,
      "Message-ID: <canary-5813@remote.example.test>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain; charset=utf-8",
      "",
      canary.inboundBody,
      "--b",
      "Content-Type: application/pdf",
      `Content-Disposition: attachment; filename="${canary.filename}"`,
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0=",
      "--b--",
      "",
    ].join("\r\n"),
  );
  return {
    from: canary.sender,
    to,
    rawSize: bytes.length,
    raw: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    headers: new Headers(),
    setReject() {},
    forward: async () => ({ messageId: "unused" }),
    reply: async () => ({ messageId: "unused" }),
  } satisfies ForwardableEmailMessage;
}

test("mail identifiers and content stay out of logs and undeclared columns", async (context) => {
  const printed = captureConsole(context);
  // The send provider fails with a 5xx that echoes the recipient and content.
  const t = await createTestApp(
    {},
    {
      emailFailure: (message) =>
        message.template === "user-message"
          ? new ProviderError(502, `rejected ${message.to} "${message.subject}" ${message.text}`)
          : undefined,
    },
  );
  context.after(t.dispose);
  // The classification model fails with a 5xx that echoes the prompt.
  t.env.AI = {
    async run(_model: string, input: unknown) {
      throw new ProviderError(503, JSON.stringify(input));
    },
  } as unknown as NonNullable<AppBindings["AI"]>;
  const { cookie } = await t.signUp(canary.owner, canary.ownerName);
  const call = (path: string, method = "GET", body?: unknown) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const { mailboxes } = (await (await call("/api/mailboxes")).json()) as {
    mailboxes: { id: string; address: string }[];
  };
  const created = await call("/api/mail/drafts", "POST", {
    requestId: crypto.randomUUID(),
    mailboxId: mailboxes[0]!.id,
    to: canary.recipient,
    subject: canary.draftSubject,
    text: canary.draftBody,
  });
  assert.equal(created.status, 201);
  const draftId = ((await created.json()) as { message: { id: string } }).message.id;
  const sent = await call(`/api/mail/${draftId}/send`, "POST", await sendInput(t, draftId));
  assert.ok(sent.status < 500, `send answered ${sent.status}`);
  assert.ok(
    !t.outbox.some((message) => message.template === "user-message"),
    "the provider refused the send",
  );

  // A verified forwarding rule matching the canary, so arrival runs forwarding.
  const db = createDb(t.env.DB);
  const [box] = await db.select().from(mailbox).where(eq(mailbox.id, mailboxes[0]!.id));
  const destinationId = crypto.randomUUID(),
    now = Date.now();
  await db.insert(forwardDestination).values({
    id: destinationId,
    organizationId: box!.organizationId,
    address: canary.forwardTo,
    state: "verified",
    revision: 1,
    expiresAt: now,
    sentAt: now,
    verifiedAt: now,
    createdAt: now,
  });
  await db.insert(forwardRule).values({
    id: crypto.randomUUID(),
    organizationId: box!.organizationId,
    mailboxId: box!.id,
    destinationId,
    name: "Canary rule",
    enabled: true,
    conditions: forwardConditionsSchema.parse({ subjectContains: "Canary inbound" }),
    createdAt: now,
  });
  // Classification and forwarding run in waitUntil tasks; await them all.
  const background: Promise<unknown>[] = [];
  await receiveEmail(
    inbound(mailboxes[0]!.address),
    t.env,
    { waitUntil: (task) => void background.push(task) },
    t.log,
  );
  assert.ok(background.length > 0, "arrival scheduled background work");
  await Promise.allSettled(background);
  const forwarded = await t.env.DB.prepare("SELECT count(*) AS n FROM forward_delivery").first<{
    n: number;
  }>();
  assert.ok((forwarded?.n ?? 0) > 0, "the forwarding rule matched the arrival");
  assert.ok(
    t.logs.some((record) => record.event === "mail.inbound" && record.outcome === "retained"),
    "the email trigger logged into the captured logger",
  );
  assert.ok(
    t.logs.some((record) => record.event === "mail.classification_failed"),
    "classification ran and its provider failure was logged",
  );
  const page = (await (await call("/api/mail?folder=inbox")).json()) as {
    messages: { id: string; subject: string }[];
  };
  const received = page.messages.find((item) => item.subject === canary.inboundSubject);
  assert.ok(received, "the inbound canary message is stored");
  assert.equal((await call(`/api/mail/${received.id}`)).status, 200);
  assert.equal((await call(`/api/mail/${received.id}/attachments`)).status, 200);
  // Rejected input still reaches validation and error logging.
  assert.equal(
    (await call("/api/mail/drafts", "POST", { to: canary.recipient, subject: canary.draftSubject }))
      .status,
    422,
  );
  assert.equal((await call(`/api/mail/${crypto.randomUUID()}`)).status, 404);
  // Anonymous client error reports are untrusted text: the route, message and
  // stack can carry identifiers from the page.
  const report = await t.request("/api/telemetry/errors", {
    method: "POST",
    body: JSON.stringify({
      platform: "web",
      name: "TypeError",
      message: `failed for ${canary.owner} at /accept-invitation/${canary.invitationId} from ${canary.clientIp}`,
      stack: `TypeError: x\n    at https://app.test/accept-invitation/${canary.invitationId}:1:2`,
      route: `/accept-invitation/${canary.invitationId}?email=${canary.owner}`,
    }),
  });
  assert.equal(report.status, 202);

  assert.ok(t.logs.length > 0, "the flow emitted log records");
  const logs = JSON.stringify(t.logs);
  const consoleText = printed.join("\n");
  for (const [name, value] of Object.entries(canary)) {
    assert.ok(!logs.includes(value), `${name} leaked into logs`);
    assert.ok(!consoleText.includes(value), `${name} leaked into console output`);
  }

  const cells = await storedCells(t.env.DB, Object.values(canary));
  for (const name of [
    "owner",
    "ownerName",
    "senderName",
    "recipient",
    "draftSubject",
    "draftBody",
    "inboundSubject",
  ] as const)
    assert.ok(
      cells.some((cell) => cell.value === canary[name]),
      `${name} was stored`,
    );
  for (const cell of cells) {
    const name = (Object.keys(canary) as (keyof typeof canary)[]).find(
      (key) => canary[key] === cell.value,
    )!;
    const declared = dataClassOf(cell.table, cell.column);
    assert.ok(
      declared && atLeast(declared, floors[name]),
      `${cell.table}.${cell.column} holds ${name} but is declared ${declared}`,
    );
  }

  const objects = await storedObjects(t.env.MAIL_FILES!, Object.values(canary));
  for (const key of objects.keys) assert.ok(objectClassOf(key), `${key} has no declared prefix`);
  assert.ok(
    objects.found.some((item) => item.value === canary.inboundBody),
    "the retained original holds the inbound body",
  );
  for (const item of objects.found) {
    const name = (Object.keys(canary) as (keyof typeof canary)[]).find(
      (key) => canary[key] === item.value,
    )!;
    const declared = objectClassOf(item.key)!;
    assert.ok(atLeast(declared, floors[name]), `${item.key} holds ${name} but is ${declared}`);
  }
});

test("provider tokens are stored only as ciphertext and never logged", async (context) => {
  const t = await notionFixture();
  context.after(t.dispose);
  t.refresh(async () => ({
    accessToken: "CANARY-NOTION-ACCESS-5813",
    refreshToken: "CANARY-NOTION-REFRESH-5813",
    workspaceId: notionGrant.workspaceId,
    workspaceName: notionGrant.workspaceName,
    botId: notionGrant.botId,
  }));
  const tokens = [
    "PRIVATE-OLD-ACCESS",
    "PRIVATE-OLD-REFRESH",
    "CANARY-NOTION-ACCESS-5813",
    "CANARY-NOTION-REFRESH-5813",
  ];
  const rotated = await refreshNotionAccess(t.env, t.actor, t.access, t.ports);
  assert.equal(rotated.accessToken, "CANARY-NOTION-ACCESS-5813");
  const row = (await t.row())!;
  assert.ok(row.accessCiphertext?.startsWith("v1."), "the stored access token is an envelope");
  assert.deepEqual(await storedCells(t.env.DB, tokens), []);
  assert.deepEqual((await storedObjects(t.env.MAIL_FILES!, tokens)).found, []);
  const logs = JSON.stringify(t.logs);
  for (const token of tokens) assert.ok(!logs.includes(token), `${token} leaked into logs`);
});
