import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  domain,
  domainClaim,
  mail,
  mailbox,
  mailDomainRouting,
  member,
} from "../../src/worker/db/schema/index.ts";
import { receiveEmail } from "../../src/worker/inbound.ts";
import { getMailRouting, updateMailRouting } from "../../src/core/contracts/mail-routing.ts";

async function fixture(literalOnlyDomains?: string[]) {
  const t = await createTestApp({ MAIL_SETUP_DOMAINS: literalOnlyDomains });
  const owner = await t.signUp("routing-owner@example.test", "Owner");
  const foreign = await t.signUp("routing-foreign@example.test", "Foreign");
  const org = (await (
    await t.request("/api/auth/organization/get-full-organization", { cookie: owner.cookie })
  ).json()) as { id: string };
  const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
    mailboxes: { id: string }[];
  };
  const foreignBoxes = (await (
    await t.request("/api/mailboxes", { cookie: foreign.cookie })
  ).json()) as { mailboxes: { id: string }[] };
  const db = createDb(t.env.DB),
    domainId = crypto.randomUUID(),
    exactId = crypto.randomUUID();
  await db.insert(domain).values({
    id: domainId,
    organizationId: org.id,
    name: "business.example.test",
    token: "proof",
    state: "active",
    createdAt: new Date().toISOString(),
  });
  await db.insert(domainClaim).values({ name: "business.example.test", domainId });
  await db.insert(mailbox).values({
    id: exactId,
    organizationId: org.id,
    address: "known@business.example.test",
    name: "Known",
  });
  const path = `/api/domains/${domainId}/routing`;
  const save = (revision: number, catchAllMailboxId: string | null, cookie = owner.cookie) =>
    t.request(path, {
      method: "PUT",
      cookie,
      body: JSON.stringify({ revision, catchAllMailboxId }),
    });
  return {
    ...t,
    db,
    owner,
    foreign,
    org,
    domainId,
    exactId,
    boxId: boxes.mailboxes[0]!.id,
    foreignBoxId: foreignBoxes.mailboxes[0]!.id,
    path,
    save,
  };
}

test("catch-all configuration requires membership, administration, current domain claim and same-workspace inbox; concurrent writes conflict", async () => {
  const t = await fixture();
  try {
    assert.equal((await t.request(t.path)).status, 401);
    assert.equal((await t.request(t.path, { cookie: t.foreign.cookie })).status, 404);
    assert.equal((await t.save(0, t.boxId, t.foreign.cookie)).status, 404);
    assert.equal((await t.save(0, t.foreignBoxId)).status, 404);
    await t.db.update(domain).set({ state: "pending" }).where(eq(domain.id, t.domainId));
    assert.equal((await t.save(0, t.boxId)).status, 409);
    await t.db.update(domain).set({ state: "active" }).where(eq(domain.id, t.domainId));
    await t.db.delete(domainClaim).where(eq(domainClaim.domainId, t.domainId));
    assert.equal((await t.save(0, t.boxId)).status, 409);
    await t.db.insert(domainClaim).values({ name: "business.example.test", domainId: t.domainId });
    await t.db.update(member).set({ role: "member" }).where(eq(member.organizationId, t.org.id));
    assert.equal((await t.save(0, t.boxId)).status, 403);
    await t.db.update(member).set({ role: "owner" }).where(eq(member.organizationId, t.org.id));
    const saves = await Promise.all([t.save(0, t.boxId), t.save(0, t.exactId)]);
    assert.deepEqual(saves.map((r) => r.status).sort(), [200, 409]);
    const read = (await (await t.request(t.path, { cookie: t.owner.cookie })).json()) as {
      routing: { revision: number; catchAllMailboxId: string; mailboxes: unknown[] };
    };
    assert.equal(read.routing.revision, 1);
    assert.ok(!JSON.stringify(read).includes("organizationId"));
    assert.equal((await t.save(0, null)).status, 409);
    assert.equal((await t.save(1, null)).status, 200);
  } finally {
    await t.dispose();
  }
});

async function deliver(
  t: Awaited<ReturnType<typeof fixture>>,
  to: string,
  messageId = "replayed@example.test",
) {
  let rejected: string | null = null;
  const bytes = new TextEncoder().encode(
    `From: Sender <sender@example.test>\r\nTo: ${to}\r\nSubject: Original recipient\r\nMessage-ID: <${messageId}>\r\n\r\nBody`,
  );
  await receiveEmail(
    {
      from: "sender@example.test",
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

test("unknown delivery is opt-in, exact addresses win and original envelope recipients deduplicate independently", async () => {
  const t = await fixture();
  try {
    assert.equal(await deliver(t, "unknown@business.example.test"), "Unknown mailbox.");
    assert.equal((await t.save(0, t.boxId)).status, 200);
    assert.equal(await deliver(t, "unknown@business.example.test"), null);
    assert.equal(await deliver(t, "unknown@business.example.test"), null);
    assert.equal(await deliver(t, "different@business.example.test"), null);
    assert.equal(await deliver(t, "known@business.example.test"), null);
    const rows = await t.db.select().from(mail);
    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows
        .filter((row) => row.mailboxId === t.boxId)
        .map((row) => row.to)
        .sort(),
      ["different@business.example.test", "unknown@business.example.test"],
    );
    assert.equal(
      rows.find((row) => row.to === "known@business.example.test")!.mailboxId,
      t.exactId,
    );
    await t.db.delete(domainClaim).where(eq(domainClaim.domainId, t.domainId));
    assert.equal(await deliver(t, "unclaimed@business.example.test"), "Unknown mailbox.");
    assert.equal(
      await deliver(t, "known@business.example.test", "claim-lost@example.test"),
      "Unknown mailbox.",
    );
    await t.db.insert(domainClaim).values({ name: "business.example.test", domainId: t.domainId });
    await t.db.update(domain).set({ state: "pending" }).where(eq(domain.id, t.domainId));
    assert.equal(await deliver(t, "inactive@business.example.test"), "Unknown mailbox.");
    assert.equal(
      await deliver(t, "known@business.example.test", "inactive-exact@example.test"),
      "Unknown mailbox.",
    );
    await t.db.update(domain).set({ state: "active" }).where(eq(domain.id, t.domainId));
    await t.db
      .update(mailDomainRouting)
      .set({ catchAllMailboxId: t.foreignBoxId })
      .where(eq(mailDomainRouting.domainId, t.domainId));
    assert.equal(await deliver(t, "foreign@business.example.test"), "Unknown mailbox.");
    assert.equal((await t.save(1, null)).status, 200);
    assert.equal(await deliver(t, "off@business.example.test"), "Unknown mailbox.");
  } finally {
    await t.dispose();
  }
});

test("configured literal-only domain cannot enable catch-all even with active claim and no inspector credential", async () => {
  const t = await fixture(["  BUSINESS.EXAMPLE.TEST  "]);
  try {
    const read = await t.request(t.path, { cookie: t.owner.cookie });
    assert.equal(read.status, 200);
    const { routing } = getMailRouting.response.parse(await read.json());
    assert.equal(routing.canRoute, false);
    assert.equal(routing.revision, 0);
    assert.equal((await t.save(0, t.boxId)).status, 409);
    assert.deepEqual(await t.db.select().from(mailDomainRouting), []);
    assert.equal(await deliver(t, "unknown@business.example.test"), "Unknown mailbox.");
    assert.equal(await deliver(t, "known@business.example.test"), null);
  } finally {
    await t.dispose();
  }
});

test("literal-only domain retains existing fallback until explicit revision-checked clear", async () => {
  const t = await fixture(["business.example.test"]);
  try {
    await t.db.insert(mailDomainRouting).values({
      domainId: t.domainId,
      organizationId: t.org.id,
      catchAllMailboxId: t.boxId,
      revision: 4,
    });
    const { routing } = getMailRouting.response.parse(
      await (await t.request(t.path, { cookie: t.owner.cookie })).json(),
    );
    assert.equal(routing.canRoute, false);
    assert.equal(routing.catchAllMailboxId, t.boxId);
    assert.equal(await deliver(t, "existing@business.example.test"), null);
    assert.equal((await t.save(4, t.exactId)).status, 409);
    assert.equal((await t.save(3, null)).status, 409);
    assert.equal((await t.save(4, null, t.foreign.cookie)).status, 404);
    const cleared = await t.save(4, null);
    assert.equal(cleared.status, 200);
    assert.deepEqual(updateMailRouting.response.parse(await cleared.json()).routing, {
      ...routing,
      catchAllMailboxId: null,
      revision: 5,
    });
    assert.equal(await deliver(t, "cleared@business.example.test"), "Unknown mailbox.");
    assert.equal(
      await deliver(t, "known@business.example.test", "literal-exact-after-clear@example.test"),
      null,
    );
  } finally {
    await t.dispose();
  }
});

test("literal-only configuration does not restrict a different active claimed domain", async () => {
  const t = await fixture(["other.example.test"]);
  try {
    assert.equal((await t.save(0, t.boxId)).status, 200);
    const { routing } = getMailRouting.response.parse(
      await (await t.request(t.path, { cookie: t.owner.cookie })).json(),
    );
    assert.equal(routing.canRoute, true);
    assert.equal(routing.catchAllMailboxId, t.boxId);
  } finally {
    await t.dispose();
  }
});
