import { draftExpected } from "../support/draft.ts";
import { sendInput } from "../support/send.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { categorySchema, mailSchema } from "../../src/core/contracts/mail.ts";

test("category editing preserves assignments, rejects duplicate names and isolates workspaces", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("category-owner@example.test"),
      other = await t.signUp("category-other@example.test");
    const call = (path: string, method: string, body?: unknown, cookie = owner.cookie) =>
      t.request(path, {
        method,
        cookie,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const boxes = (await (await call("/api/mailboxes", "GET")).json()) as {
      mailboxes: { id: string }[];
    };
    const response = await call("/api/categories", "POST", {
      name: "Clients",
      description: "Client conversations",
      color: "blue",
    });
    assert.equal(response.status, 201);
    const created = (await response.json()) as { category: unknown };
    const category = categorySchema.parse(created.category);
    const draft = (await (
      await call("/api/mail/drafts", "POST", {
        requestId: crypto.randomUUID(),
        mailboxId: boxes.mailboxes[0]!.id,
        text: "Keep this message",
      })
    ).json()) as { message: { id: string } };
    await call(`/api/mail/${draft.message.id}`, "PATCH", { categoryId: category.id });
    const body = { name: "Customers", description: "Paid customer conversations", color: "violet" };
    assert.equal((await call(`/api/categories/${category.id}`, "PUT", body, "")).status, 401);
    assert.equal(
      (await call(`/api/categories/${category.id}`, "PUT", body, other.cookie)).status,
      404,
    );
    assert.equal(
      (await call(`/api/categories/${category.id}`, "PUT", { ...body, name: "" })).status,
      422,
    );
    assert.equal(
      (await call(`/api/categories/${category.id}`, "PUT", { ...body, color: "invalid" })).status,
      422,
    );
    const updated = await call(`/api/categories/${category.id}`, "PUT", body);
    assert.equal(updated.status, 200);
    const output = (await updated.json()) as { category: unknown };
    assert.deepEqual(categorySchema.parse(output.category), { ...body, id: category.id });
    assert.ok(!JSON.stringify(output).includes("organizationId"));
    const assigned = (await (await call(`/api/mail/${draft.message.id}`, "GET")).json()) as {
      message: unknown;
    };
    assert.equal(mailSchema.parse(assigned.message).categoryId, category.id);
    assert.equal(
      (await call(`/api/categories/${category.id}`, "PUT", { ...body, name: "People" })).status,
      409,
    );
    assert.equal(
      (await call(`/api/categories/${category.id}`, "DELETE", undefined, other.cookie)).status,
      404,
    );
    await t.env.DB.prepare(
      "UPDATE mail SET confidence = 90, classification_model = 'clef-flash' WHERE id = ?",
    )
      .bind(draft.message.id)
      .run();
    assert.equal((await call(`/api/categories/${category.id}`, "DELETE")).status, 200);
    const retained = mailSchema.parse(
      ((await (await call(`/api/mail/${draft.message.id}`, "GET")).json()) as { message: unknown })
        .message,
    );
    assert.equal(retained.text, "Keep this message");
    assert.equal(retained.folder, "drafts");
    assert.equal(retained.categoryId, null);
    assert.equal(retained.confidence, null);
    assert.equal(retained.classificationModel, null);
  } finally {
    await t.dispose();
  }
});

test("two concurrent category renames cannot both claim the same workspace name", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("category-race@example.test");
    const call = (path: string, method: string, body: unknown) =>
      t.request(path, { method, cookie: owner.cookie, body: JSON.stringify(body) });
    const categories = await Promise.all(
      ["One", "Two"].map(async (name) => {
        const r = await call("/api/categories", "POST", { name });
        return ((await r.json()) as { category: { id: string } }).category.id;
      }),
    );
    const updates = await Promise.all(
      categories.map((id) => call(`/api/categories/${id}`, "PUT", { name: "Shared" })),
    );
    assert.deepEqual(updates.map((r) => r.status).sort(), [200, 409]);
    assert.equal(t.logs.filter((entry) => entry.level === "error").length, 0);
  } finally {
    await t.dispose();
  }
});

test("restoration returns draft, sent and incoming mail to their original mailbox folders", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("restore-owner@example.test"),
      other = await t.signUp("restore-other@example.test");
    const call = (path: string, method: string, body?: unknown, cookie = owner.cookie) =>
      t.request(path, {
        method,
        cookie,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const boxes = (await (await call("/api/mailboxes", "GET")).json()) as {
      mailboxes: { id: string }[];
    };
    const body = {
      mailboxId: boxes.mailboxes[0]!.id,
      to: "recipient@example.test",
      subject: "Trashed draft",
      text: "Still editable",
    };
    const id = (
      (await (
        await call("/api/mail/drafts", "POST", { requestId: crypto.randomUUID(), ...body })
      ).json()) as { message: { id: string } }
    ).message.id;
    assert.equal((await call(`/api/mail/${id}/restore`, "POST", {}, "")).status, 401);
    assert.equal((await call(`/api/mail/${id}/restore`, "POST", {})).status, 409);
    await call(`/api/mail/${id}`, "PATCH", { folder: "trash" });
    assert.equal((await call(`/api/mail/${id}/restore`, "POST", {}, other.cookie)).status, 404);
    const restored = await call(`/api/mail/${id}/restore`, "POST", {});
    assert.equal(restored.status, 200);
    assert.equal(
      mailSchema.parse(((await restored.json()) as { message: unknown }).message).folder,
      "drafts",
    );
    assert.equal(
      (
        await call(`/api/mail/drafts/${id}`, "PUT", {
          expected: await draftExpected(t, id),
          ...body,
          text: "Edited after restoration",
        })
      ).status,
      200,
    );
    assert.equal((await call(`/api/mail/${id}/send`, "POST", await sendInput(t, id))).status, 200);
    await call(`/api/mail/${id}`, "PATCH", { folder: "trash" });
    const sent = await call(`/api/mail/${id}/restore`, "POST", {});
    assert.equal(sent.status, 200);
    assert.equal(
      mailSchema.parse(((await sent.json()) as { message: unknown }).message).folder,
      "sent",
    );
    assert.equal((await call(`/api/mail/${id}/send`, "POST", await sendInput(t, id))).status, 409);
    await call("/api/demo", "POST", {});
    const incoming = (
      (await (await call("/api/mail?folder=inbox", "GET")).json()) as { messages: { id: string }[] }
    ).messages[0]!.id;
    await call(`/api/mail/${incoming}`, "PATCH", { folder: "trash" });
    const inbox = await call(`/api/mail/${incoming}/restore`, "POST", {});
    assert.equal(inbox.status, 200);
    assert.equal(
      mailSchema.parse(((await inbox.json()) as { message: unknown }).message).folder,
      "inbox",
    );
    await t.env.DB.prepare(
      "UPDATE mail SET folder = 'archive', delivery_state = 'uncertain' WHERE id = ?",
    )
      .bind(id)
      .run();
    assert.equal((await call(`/api/mail/${id}/restore`, "POST", {})).status, 409);
  } finally {
    await t.dispose();
  }
});

test("classification sends a bounded excerpt and one copy of category criteria while preserving stored mail", async () => {
  let calls = 0;
  const original = "Please pay invoice 42.\n-- \n" + "Signature material ".repeat(3000);
  const t = await createTestApp({
    AI_GATEWAY_ID: "senlo-test",
    AI: {
      async run(_model, input, options) {
        calls++;
        assert.deepEqual(options, {
          gateway: { id: "senlo-test", skipCache: true, collectLog: false },
        });
        assert.ok("questions" in input);
        const state = input.state as {
          email: { subject: string; text: string };
          categories?: unknown;
        };
        assert.deepEqual(state.email, {
          subject: "Invoice",
          text: "Please pay invoice 42.",
        });
        assert.equal(state.categories, undefined);
        const entries = Object.entries(input.questions.category!.criteria);
        const [choice] = entries.find(([, description]) =>
          description.includes("payment requests"),
        )!;
        return { answers: { category: { choice, probabilities: { [choice]: 0.95 } } } };
      },
    },
  });
  try {
    const owner = await t.signUp("classification-input@example.test");
    const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
      mailboxes: { id: string }[];
    };
    const created = await t.request("/api/mail/drafts", {
      cookie: owner.cookie,
      method: "POST",
      body: JSON.stringify({
        mailboxId: boxes.mailboxes[0]!.id,
        subject: "Invoice",
        text: original,
        requestId: crypto.randomUUID(),
      }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const { message } = (await created.json()) as { message: { id: string } };
    const response = await t.request(`/api/mail/${message.id}/classify`, {
      cookie: owner.cookie,
      method: "POST",
      body: JSON.stringify({ model: "clef-flash" }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const classified = mailSchema.parse(((await response.json()) as { message: unknown }).message);
    assert.ok(classified.categoryId);
    assert.equal(classified.text, original);
    assert.equal(calls, 1);
  } finally {
    await t.dispose();
  }
});

test("classification does not attach a category changed or deleted during inference", async () => {
  let choice = "",
    duringInference: () => Promise<void> = async () => {};
  const t = await createTestApp({
    AI: {
      async run() {
        await duringInference();
        return { answers: { category: { choice, probabilities: { [choice]: 0.95 } } } };
      },
    },
  });
  try {
    const owner = await t.signUp("category-inference@example.test");
    const call = (path: string, method: string, body: unknown) =>
      t.request(path, { cookie: owner.cookie, method, body: JSON.stringify(body) });
    const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
      mailboxes: { id: string }[];
    };
    const created = (await (
      await call("/api/categories", "POST", { name: "Pending", description: "Original criteria" })
    ).json()) as { category: { id: string } };
    choice = created.category.id;
    const draft = (await (
      await call("/api/mail/drafts", "POST", {
        requestId: crypto.randomUUID(),
        mailboxId: boxes.mailboxes[0]!.id,
        subject: "Incoming idea",
        text: "A thought",
      })
    ).json()) as { message: { id: string } };
    const classify = async () =>
      mailSchema.parse(
        (
          (await (
            await call(`/api/mail/${draft.message.id}/classify`, "POST", { model: "clef-flash" })
          ).json()) as { message: unknown }
        ).message,
      );
    duringInference = async () => {
      assert.equal(
        (
          await call(`/api/categories/${choice}`, "PUT", {
            name: "Pending",
            description: "Changed criteria",
          })
        ).status,
        200,
      );
    };
    const changed = await classify();
    assert.equal(changed.categoryId, null);
    assert.equal(changed.confidence, null);
    assert.equal(changed.classificationModel, null);
    duringInference = async () => {
      assert.equal((await call(`/api/categories/${choice}`, "DELETE", {})).status, 200);
    };
    assert.equal((await classify()).categoryId, null);
    assert.equal(t.logs.filter((entry) => entry.level === "error").length, 0);
  } finally {
    await t.dispose();
  }
});

test("classification considers categories beyond fifty and preserves intervening manual assignments", async () => {
  let choice = "",
    duringInference: () => Promise<void> = async () => {};
  const t = await createTestApp({
    AI: {
      async run(_model, input) {
        assert.ok(JSON.stringify(input).includes(choice));
        await duringInference();
        return { answers: { category: { choice, probabilities: { [choice]: 0.95 } } } };
      },
    },
  });
  try {
    const owner = await t.signUp("many-categories@example.test");
    const call = (path: string, method: string, body: unknown) =>
      t.request(path, { cookie: owner.cookie, method, body: JSON.stringify(body) });
    const boxes = (await (await t.request("/api/mailboxes", { cookie: owner.cookie })).json()) as {
      mailboxes: { id: string }[];
    };
    const org = (await (
      await t.request("/api/auth/organization/get-full-organization", { cookie: owner.cookie })
    ).json()) as { id: string };
    await t.env.DB.batch(
      Array.from({ length: 55 }, (_, i) =>
        t.env.DB.prepare(
          "INSERT INTO mail_category (id, organization_id, name, description, color) VALUES (?, ?, ?, '', 'sage')",
        ).bind(`category-${i}`, org.id, `Category ${i}`),
      ),
    );
    choice = "category-54";
    const draft = (await (
      await call("/api/mail/drafts", "POST", {
        requestId: crypto.randomUUID(),
        mailboxId: boxes.mailboxes[0]!.id,
        subject: "Idea",
        text: "A thought",
      })
    ).json()) as { message: { id: string } };
    const classify = async () =>
      mailSchema.parse(
        (
          (await (
            await call(`/api/mail/${draft.message.id}/classify`, "POST", { model: "clef-flash" })
          ).json()) as { message: unknown }
        ).message,
      );
    assert.equal((await classify()).categoryId, choice);
    duringInference = async () => {
      assert.equal(
        (await call(`/api/mail/${draft.message.id}`, "PATCH", { categoryId: "category-0" })).status,
        200,
      );
    };
    const kept = await classify();
    assert.equal(kept.categoryId, "category-0");
    assert.equal(kept.confidence, null);
    assert.equal(kept.classificationModel, null);
  } finally {
    await t.dispose();
  }
});
