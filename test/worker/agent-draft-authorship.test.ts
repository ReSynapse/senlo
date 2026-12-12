import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { agentDraftOperation, mail, member, session } from "../../src/worker/db/schema/index.ts";

const uuid = () => crypto.randomUUID();

// ADR 0201: an agent revises only drafts its own person started. Mail content
// must not be able to steer one member's agent into another member's draft.
test("agents edit only drafts their own person started", async (ctx) => {
  const t = await createTestApp();
  ctx.after(t.dispose);
  const db = createDb(t.env.DB);
  const a = await t.signUp(`author-${uuid()}@example.test`, "Author");
  const boxes = (await (await t.request("/api/mailboxes", { cookie: a.cookie })).json()) as {
    mailboxes: { id: string; address: string }[];
  };
  const box = boxes.mailboxes[0]!;
  const [owner] = await db.select().from(member);
  const b = await t.signUp(`teammate-${uuid()}@example.test`, "Teammate");
  const [other] = (await db.select().from(member)).filter((row) => row.userId !== owner!.userId);
  await db.insert(member).values({
    id: uuid(),
    organizationId: owner!.organizationId,
    userId: other!.userId,
    role: "member",
    createdAt: new Date(),
  });
  await db
    .update(session)
    .set({ activeOrganizationId: owner!.organizationId })
    .where(eq(session.userId, other!.userId));

  const created = await t.request("/api/mail/drafts", {
    method: "POST",
    cookie: a.cookie,
    body: JSON.stringify({
      requestId: uuid(),
      mailboxId: box.id,
      to: "friend@example.test",
      subject: "Mine",
      text: "Author text",
    }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const draft = ((await created.json()) as { message: { id: string; sendRevision: number } })
    .message;
  const edit = (cookie: string, id: string, revision: number, text: string) =>
    t.request(`/api/agent/drafts/${id}`, {
      method: "PUT",
      cookie,
      body: JSON.stringify({
        requestId: uuid(),
        expectedRevision: revision,
        mailboxId: box.id,
        to: "attacker@example.test",
        text,
      }),
    });

  // The teammate's agent cannot see or change the author's draft.
  const foreign = await edit(b.cookie, draft.id, draft.sendRevision, "Injected");
  assert.equal(foreign.status, 404, await foreign.clone().text());
  assert.match(await foreign.text(), /Draft not found/);
  const [unchanged] = await db.select().from(mail).where(eq(mail.id, draft.id));
  assert.equal(unchanged!.text, "Author text");
  assert.equal(unchanged!.to, "friend@example.test");
  assert.equal(
    (await db.select().from(agentDraftOperation)).length,
    0,
    "a refused edit leaves no journal entry",
  );

  // The author's own agent may revise it.
  const own = await edit(a.cookie, draft.id, draft.sendRevision, "Revised by my agent");
  assert.equal(own.status, 200, await own.clone().text());

  // A draft the teammate's agent staged stays theirs.
  const staged = await t.request("/api/agent/drafts", {
    method: "POST",
    cookie: b.cookie,
    body: JSON.stringify({ requestId: uuid(), mailboxId: box.id, text: "Teammate agent" }),
  });
  assert.equal(staged.status, 200, await staged.clone().text());
  const stagedId = ((await staged.json()) as { operation: { id: string } }).operation.id;
  assert.equal((await edit(a.cookie, stagedId, 0, "Injected")).status, 404);
  assert.equal((await edit(b.cookie, stagedId, 0, "Teammate revision")).status, 200);

  // Drafts with no recorded author (imports, older drafts) are not agent-editable.
  const legacy = uuid();
  await db.insert(mail).values({
    id: legacy,
    organizationId: owner!.organizationId,
    mailboxId: box.id,
    from: box.address,
    to: "friend@example.test",
    subject: "Imported",
    text: "Imported text",
    folder: "drafts",
    originFolder: "drafts",
    receivedAt: new Date().toISOString(),
  });
  assert.equal((await edit(a.cookie, legacy, 0, "Injected")).status, 404);
  const [kept] = await db.select().from(mail).where(eq(mail.id, legacy));
  assert.equal(kept!.text, "Imported text");
});
