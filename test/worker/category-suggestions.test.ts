import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { category, mail, mailbox } from "../../src/worker/db/schema/index.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import {
  acceptCategorySuggestion,
  listCategorySuggestions,
} from "../../src/core/contracts/mail.ts";

const encoder = new TextEncoder();

type Reply = { category?: [string, number]; newCategory?: [string, number] };
type Input = { questions: Record<string, { criteria: Record<string, string> }> };

async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("category-suggestions@example.test");
    const { mailboxes } = (await (
      await t.request("/api/mailboxes", { cookie: owner.cookie })
    ).json()) as { mailboxes: { id: string }[] };
    const db = createDb(t.env.DB),
      [box] = await db.select().from(mailbox).where(eq(mailbox.id, mailboxes[0]!.id));
    assert.ok(box);
    const categories = await db
      .select()
      .from(category)
      .where(eq(category.organizationId, box.organizationId));
    const work = categories.find((row) => row.name === "Work");
    assert.ok(work);
    const inputs: Input[] = [];
    let reply: Reply = {};
    t.env.AI = {
      async run(_model: string, input: Input) {
        inputs.push(input);
        const answers: Record<string, unknown> = {
          spam: { choice: "not_spam", probabilities: { not_spam: 0.99 } },
        };
        if (reply.category)
          answers.category = {
            choice: reply.category[0],
            probabilities: { [reply.category[0]]: reply.category[1] },
          };
        if (reply.newCategory)
          answers.new_category = {
            choice: reply.newCategory[0],
            probabilities: { [reply.newCategory[0]]: reply.newCategory[1] },
          };
        return { answers };
      },
    } as unknown as NonNullable<AppBindings["AI"]>;
    async function deliver(next: Reply) {
      reply = next;
      const from = "digest@remote.example.test";
      const bytes = encoder.encode(
        [
          `From: Remote <${from}>`,
          `To: ${box!.address}`,
          "Subject: Weekly digest",
          `Message-ID: <${crypto.randomUUID()}@remote.example.test>`,
          "Content-Type: text/plain; charset=utf-8",
          "",
          "Synthetic digest body.",
          "",
        ].join("\r\n"),
      );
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
        { dispatchForwarding: false },
      );
      await Promise.all(pending);
      assert.ok(receipt);
      return receipt.mailId;
    }
    const read = async (id: string) =>
      (await db.select().from(mail).where(eq(mail.id, id)).limit(1))[0]!;
    return { t, db, box, owner, work, inputs, deliver, read };
  });
}

test("a confident pick applies; an unsure one is only suggested", async () => {
  const { t, owner, work, deliver, read } = await setup();
  const applied = await read(await deliver({ category: [work.id, 0.8] }));
  assert.equal(applied.categoryId, work.id);
  assert.equal(applied.suggestedCategoryId, null);

  const unsure = await deliver({ category: [work.id, 0.43] });
  const row = await read(unsure);
  assert.equal(row.categoryId, null);
  assert.equal(row.suggestedCategoryId, work.id);
  const shown = (await (
    await t.request(`/api/mail/${unsure}`, { cookie: owner.cookie })
  ).json()) as { message: { suggestedCategoryId: string | null } };
  assert.equal(shown.message.suggestedCategoryId, work.id);

  const tooUnsure = await read(await deliver({ category: [work.id, 0.3] }));
  assert.equal(tooUnsure.categoryId, null);
  assert.equal(tooUnsure.suggestedCategoryId, null);

  // Using the suggestion is an ordinary category edit and clears it.
  const patched = await t.request(`/api/mail/${unsure}`, {
    method: "PATCH",
    cookie: owner.cookie,
    body: JSON.stringify({ categoryId: work.id }),
  });
  assert.equal(patched.status, 200);
  const filed = await read(unsure);
  assert.equal(filed.categoryId, work.id);
  assert.equal(filed.suggestedCategoryId, null);
});

test("removing a category clears suggestions pointing at it", async () => {
  const { t, owner, work, deliver, read } = await setup();
  const id = await deliver({ category: [work.id, 0.5] });
  assert.equal((await read(id)).suggestedCategoryId, work.id);
  const removed = await t.request(`/api/categories/${work.id}`, {
    method: "DELETE",
    cookie: owner.cookie,
  });
  assert.equal(removed.status, 200);
  assert.equal((await read(id)).suggestedCategoryId, null);
});

test("the new-category question offers only catalog keys the workspace lacks", async () => {
  const { work, inputs, deliver } = await setup();
  await deliver({ category: [work.id, 0.9] });
  const criteria = inputs.at(-1)!.questions.new_category!.criteria;
  assert.ok(criteria.newsletters?.startsWith("Newsletters:"));
  assert.ok(criteria.none);
  // The defaults (People, Work, Updates, Invoices) are not in the catalog, so
  // every catalog entry is offered; an added one drops out.
  assert.equal(Object.keys(criteria).includes("work"), false);
});

test("a new workspace asks the model with the measured default descriptions", async () => {
  const { db, box, work, inputs, deliver } = await setup();
  await deliver({ category: [work.id, 0.9] });
  const rows = await db
    .select()
    .from(category)
    .where(eq(category.organizationId, box.organizationId));
  const criteria = inputs.at(-1)!.questions.category!.criteria;
  // The wording is the behaviour (ADR 0222): People and Work are told apart by
  // subject, so a business message a person wrote no longer fits both.
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.name, criteria[row.id]])), {
    People:
      "People: Messages a person wrote to you about personal matters: friends, family and private life",
    Work: "Work: Messages a person wrote to you about business: clients, projects, suppliers, support cases, introductions and meeting invitations",
    Updates: "Updates: Newsletters, product updates and automated notifications",
    Invoices: "Invoices: Invoices, bills and payment requests addressed to this business",
  });
  // A stricter "none" wording drew more score away from fitting categories.
  assert.equal(criteria.uncategorized, "No category fits");
  assert.deepEqual(Object.fromEntries(rows.map((row) => [row.name, row.view])), {
    People: "chat",
    Work: "chat",
    Updates: "page",
    Invoices: "page",
  });
});

test("repeated uncategorised mail suggests a new category; adding it files that mail", async () => {
  const { t, db, box, owner, work, inputs, deliver, read } = await setup();
  const list = async () =>
    listCategorySuggestions.response.parse(
      await (await t.request("/api/category-suggestions", { cookie: owner.cookie })).json(),
    ).suggestions;

  const first = await deliver({
    category: ["uncategorized", 0.9],
    newCategory: ["newsletters", 0.8],
  });
  assert.equal((await read(first)).suggestedNewCategory, "newsletters");
  assert.deepEqual(await list(), [], "one message is not enough");

  // Low-confidence and "none" answers never count.
  await deliver({ category: ["uncategorized", 0.9], newCategory: ["newsletters", 0.5] });
  await deliver({ category: ["uncategorized", 0.9], newCategory: ["none", 0.9] });
  // A message that got a category is not a candidate.
  const filed = await deliver({ category: [work.id, 0.9], newCategory: ["newsletters", 0.9] });
  assert.equal((await read(filed)).suggestedNewCategory, null);
  assert.deepEqual(await list(), []);

  const second = await deliver({
    category: ["uncategorized", 0.9],
    newCategory: ["newsletters", 0.9],
  });
  const [suggestion] = await list();
  assert.equal(suggestion?.key, "newsletters");
  assert.equal(suggestion?.name, "Newsletters");
  assert.equal(suggestion?.count, 2);

  const accepted = await t.request("/api/category-suggestions/newsletters", {
    method: "POST",
    cookie: owner.cookie,
    body: "{}",
  });
  assert.equal(accepted.status, 201);
  const body = acceptCategorySuggestion.response.parse(await accepted.json());
  assert.equal(body.category.name, "Newsletters");
  assert.equal(body.category.view, "page");
  assert.equal(body.assigned, 2);
  for (const id of [first, second]) {
    const row = await read(id);
    assert.equal(row.categoryId, body.category.id);
    assert.equal(row.suggestedNewCategory, null);
  }
  assert.deepEqual(await list(), []);
  const again = await t.request("/api/category-suggestions/newsletters", {
    method: "POST",
    cookie: owner.cookie,
    body: "{}",
  });
  assert.equal(again.status, 409);

  // Once added, the catalog entry is no longer asked about.
  await deliver({ category: ["uncategorized", 0.9] });
  assert.equal("newsletters" in inputs.at(-1)!.questions.new_category!.criteria, false);
  const categories = await db
    .select()
    .from(category)
    .where(eq(category.organizationId, box.organizationId));
  assert.ok(categories.some((row) => row.name === "Newsletters"));
});

test("dismissing a suggestion forgets it until new mail points at it again", async () => {
  const { t, owner, deliver } = await setup();
  const list = async () =>
    listCategorySuggestions.response.parse(
      await (await t.request("/api/category-suggestions", { cookie: owner.cookie })).json(),
    ).suggestions;
  for (let i = 0; i < 2; i++)
    await deliver({ category: ["uncategorized", 0.9], newCategory: ["travel", 0.9] });
  assert.equal((await list())[0]?.key, "travel");
  const dismissed = await t.request("/api/category-suggestions/travel", {
    method: "DELETE",
    cookie: owner.cookie,
  });
  assert.equal(dismissed.status, 200);
  assert.deepEqual(await list(), []);
  const unknown = await t.request("/api/category-suggestions/made-up", {
    method: "POST",
    cookie: owner.cookie,
    body: "{}",
  });
  assert.equal(unknown.status, 422);
});

test("suggestions are scoped to the caller's workspace", async () => {
  const { t, deliver } = await setup();
  for (let i = 0; i < 2; i++)
    await deliver({ category: ["uncategorized", 0.9], newCategory: ["jobs", 0.9] });
  const other = await t.signUp("category-suggestions-other@example.test");
  await t.request("/api/mailboxes", { cookie: other.cookie });
  const response = await t.request("/api/category-suggestions", { cookie: other.cookie });
  assert.equal(response.status, 200);
  assert.deepEqual(listCategorySuggestions.response.parse(await response.json()).suggestions, []);
  const accept = await t.request("/api/category-suggestions/jobs", {
    method: "POST",
    cookie: other.cookie,
    body: "{}",
  });
  // Adding works for the other workspace, but files none of the first workspace's mail.
  assert.equal(accept.status, 201);
  assert.equal(acceptCategorySuggestion.response.parse(await accept.json()).assigned, 0);
});
