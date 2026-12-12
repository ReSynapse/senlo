import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  domain,
  domainClaim,
  forwardDelivery,
  forwardDestination,
  forwardRule,
  mail,
  mailbox,
  mailFilter,
} from "../../src/worker/db/schema/index.ts";
import { receiveEmail } from "../../src/worker/inbound.ts";
import { operatorRoleTarget } from "../../src/worker/public-mail.ts";
import { categoriseIncoming } from "../../src/worker/mail-spam-filter.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { forwardConditionsSchema } from "../../src/core/contracts/mail-forwarding.ts";
import { mailFilterConditionsSchema } from "../../src/core/contracts/mail-filters.ts";

const OPERATOR = "reports@ops.example.test";
const publicConfig = {
  PUBLIC_SIGNUP_ENABLED: "true",
  PUBLIC_MAIL_DOMAIN: "senlo.test",
  MAIL_DOMAIN: "example.org",
  WORKSPACE_OWNER_EMAIL: "owner@example.org",
  OPERATOR_MAILBOX: OPERATOR,
  TERMS_VERSION: "2026-10-29",
};

async function fixture(env: Record<string, string> = publicConfig) {
  const t = await createTestApp(env);
  const operator = await t.signUp("operator@example.test", "Operator");
  const customer = await t.signUp("customer@example.test", "Customer");
  const orgOf = async (cookie: string) =>
    (
      (await (
        await t.request("/api/auth/organization/get-full-organization", {
          cookie,
        })
      ).json()) as { id: string }
    ).id;
  const db = createDb(t.env.DB),
    operatorOrg = await orgOf(operator.cookie),
    customerOrg = await orgOf(customer.cookie),
    domainId = crypto.randomUUID(),
    operatorBoxId = crypto.randomUUID(),
    now = Date.now();
  await db.insert(domain).values({
    id: domainId,
    organizationId: operatorOrg,
    name: "ops.example.test",
    token: "proof",
    state: "active",
    createdAt: new Date().toISOString(),
  });
  await db.insert(domainClaim).values({ name: "ops.example.test", domainId });
  await db.insert(mailbox).values({
    id: operatorBoxId,
    organizationId: operatorOrg,
    address: OPERATOR,
    name: "Reports",
  });
  // A forwarding rule on the operator mailbox must not re-send role mail.
  const destinationId = crypto.randomUUID();
  await db.insert(forwardDestination).values({
    id: destinationId,
    organizationId: operatorOrg,
    address: "archive@external.example.test",
    state: "verified",
    revision: 1,
    expiresAt: now,
    sentAt: now,
    verifiedAt: now,
    createdAt: now,
  });
  await db.insert(forwardRule).values({
    id: crypto.randomUUID(),
    organizationId: operatorOrg,
    mailboxId: operatorBoxId,
    destinationId,
    name: "Everything",
    enabled: true,
    conditions: forwardConditionsSchema.parse({}),
    createdAt: now,
  });
  async function deliver(to: string, messageId: string = crypto.randomUUID()) {
    let rejected: string | null = null;
    const bytes = new TextEncoder().encode(
      `From: Reporter <reporter@remote.example.test>\r\nTo: ${to}\r\nSubject: Abuse report\r\nMessage-ID: <${messageId}@remote.example.test>\r\n\r\nHeaders attached.`,
    );
    await receiveEmail(
      {
        from: "reporter@remote.example.test",
        to,
        rawSize: bytes.byteLength,
        raw: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        headers: new Headers(),
        setReject(reason) {
          rejected = reason;
        },
        forward: async () => ({ messageId: "unused" }),
        reply: async () => ({ messageId: "unused" }),
      },
      t.env,
      { waitUntil() {} },
    );
    return rejected;
  }
  return {
    ...t,
    db,
    operatorOrg,
    customerOrg,
    domainId,
    operatorBoxId,
    deliver,
  };
}

test("platform abuse@, postmaster@ and support@ reach the configured operator mailbox without forwarding", async () => {
  const t = await fixture();
  try {
    assert.equal(await t.deliver("abuse@senlo.test", "report-1"), null);
    // An exact retry of the same receipt stores nothing new.
    assert.equal(await t.deliver("abuse@senlo.test", "report-1"), null);
    assert.equal(await t.deliver(" Postmaster@SENLO.test "), null);
    assert.equal(await t.deliver("support@senlo.test"), null);
    const rows = await t.db.select().from(mail);
    assert.deepEqual(rows.map((row) => row.to).sort(), [
      "abuse@senlo.test",
      "postmaster@senlo.test",
      "support@senlo.test",
    ]);
    for (const row of rows) {
      assert.equal(row.mailboxId, t.operatorBoxId);
      assert.equal(row.organizationId, t.operatorOrg);
      assert.equal(row.envelopeTo, row.to);
    }
    assert.deepEqual(await t.db.select().from(forwardDelivery), []);
    // The operator's own mailbox keeps ordinary routing and forwarding.
    assert.equal(await t.deliver(OPERATOR), null);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 1);
  } finally {
    await t.dispose();
  }
});

test("platform role mail never reaches the model, even with workspace AI on", async () => {
  const t = await fixture();
  try {
    const prompts: string[] = [];
    t.env.AI = {
      async run(_model: string, input: unknown) {
        prompts.push(JSON.stringify(input));
        return { answers: { spam: { choice: "not_spam", probabilities: { not_spam: 0.99 } } } };
      },
    } as unknown as NonNullable<AppBindings["AI"]>;
    assert.equal(await t.deliver("abuse@senlo.test"), null);
    assert.equal(await t.deliver("support@senlo.test"), null);
    const roleMail = await t.db.select().from(mail);
    assert.equal(roleMail.length, 2);
    // A workspace filter that matches every message never touches role mail (ADR 0233).
    await t.db.insert(mailFilter).values({
      id: crypto.randomUUID(),
      organizationId: t.operatorOrg,
      name: "Everything to Trash",
      enabled: true,
      position: 1,
      conditions: mailFilterConditionsSchema.parse({ from: "@" }),
      trash: true,
      createdAt: Date.now(),
    });
    for (const row of roleMail) {
      const result = await categoriseIncoming(t.env, t.operatorOrg, row.id);
      assert.deepEqual(result, {
        outcome: "skipped_operator_role",
        spam: false,
        filtered: false,
        callIds: [],
      });
      const [after] = await t.db.select().from(mail).where(eq(mail.id, row.id));
      assert.equal(after?.classificationModel, null);
      assert.equal(after?.folder, "inbox");
      assert.equal(after?.filterId, null);
    }
    assert.deepEqual(prompts, []);
    // The operator's own address keeps ordinary categorisation.
    assert.equal(await t.deliver(OPERATOR), null);
    const [own] = (await t.db.select().from(mail)).filter((row) => row.to === OPERATOR);
    assert.ok(own);
    assert.notEqual(
      (await categoriseIncoming(t.env, t.operatorOrg, own.id)).outcome,
      "skipped_operator_role",
    );
    assert.ok(prompts.length > 0);
    const [filed] = await t.db.select().from(mail).where(eq(mail.id, own.id));
    assert.equal(filed?.folder, "trash", "the operator's own address is filtered like any mailbox");
  } finally {
    await t.dispose();
  }
});

test("only exact platform role names route; other names, subdomains and tags stay unknown", async () => {
  const t = await fixture();
  try {
    for (const to of [
      "hostmaster@senlo.test",
      "webmaster@senlo.test",
      "abuse+tag@senlo.test",
      "abuse@mail.senlo.test",
      "abuse@example.org",
      "abuse@ops.example.test",
      "support+tag@senlo.test",
      "support@ops.example.test",
    ])
      assert.equal(await t.deliver(to), "Unknown mailbox.", to);
    assert.deepEqual(await t.db.select().from(mail), []);
  } finally {
    await t.dispose();
  }
});

test("the operator route fails closed when its mailbox or receiving authority is gone", async () => {
  const t = await fixture();
  try {
    await t.db.delete(domainClaim).where(eq(domainClaim.domainId, t.domainId));
    assert.equal(await t.deliver("abuse@senlo.test"), "Unknown mailbox.");
    await t.db.insert(domainClaim).values({ name: "ops.example.test", domainId: t.domainId });
    await t.db.update(domain).set({ state: "pending" }).where(eq(domain.id, t.domainId));
    assert.equal(await t.deliver("abuse@senlo.test"), "Unknown mailbox.");
    await t.db.update(domain).set({ state: "active" }).where(eq(domain.id, t.domainId));
    await t.db.delete(mailbox).where(eq(mailbox.id, t.operatorBoxId));
    assert.equal(await t.deliver("postmaster@senlo.test"), "Unknown mailbox.");
    assert.deepEqual(await t.db.select().from(mail), []);
  } finally {
    await t.dispose();
  }
});

test("role routing is off without a platform domain and refuses an invalid operator mailbox", () => {
  assert.equal(
    operatorRoleTarget({ OPERATOR_MAILBOX: OPERATOR } as never, "abuse@senlo.test"),
    undefined,
  );
  assert.equal(operatorRoleTarget(publicConfig as never, "alice@senlo.test"), undefined);
  assert.equal(operatorRoleTarget(publicConfig as never, "abuse@senlo.test"), OPERATOR);
  assert.equal(
    operatorRoleTarget({ ...publicConfig, OPERATOR_MAILBOX: " " } as never, "abuse@senlo.test"),
    null,
  );
  for (const OPERATOR_MAILBOX of [
    "abuse@senlo.test",
    "postmaster@senlo.test",
    "support@senlo.test",
    "nobody",
    "a@dev",
  ])
    assert.throws(
      () => operatorRoleTarget({ ...publicConfig, OPERATOR_MAILBOX } as never, "abuse@senlo.test"),
      /operator mailbox/,
      OPERATOR_MAILBOX,
    );
  // A misconfiguration affects only role mail, not ordinary recipients.
  assert.equal(
    operatorRoleTarget(
      { ...publicConfig, OPERATOR_MAILBOX: "abuse@senlo.test" } as never,
      "alice@senlo.test",
    ),
    undefined,
  );
});

test("a public platform mailbox can be the operator mailbox during the friends beta", async () => {
  const t = await fixture({ ...publicConfig, OPERATOR_MAILBOX: "owner@senlo.test" });
  try {
    const ownerBox = crypto.randomUUID();
    await t.db.insert(mailbox).values({
      id: ownerBox,
      organizationId: t.operatorOrg,
      address: "owner@senlo.test",
      name: "Owner",
    });
    assert.equal(await t.deliver("support@senlo.test"), null);
    assert.equal(await t.deliver("abuse@senlo.test"), null);
    const rows = await t.db.select().from(mail);
    assert.equal(rows.length, 2);
    for (const row of rows) assert.equal(row.mailboxId, ownerBox);
    assert.deepEqual(await t.db.select().from(forwardDelivery), []);
    await t.db.delete(mailbox).where(eq(mailbox.id, ownerBox));
    assert.equal(await t.deliver("support@senlo.test"), "Unknown mailbox.");
  } finally {
    await t.dispose();
  }
});
