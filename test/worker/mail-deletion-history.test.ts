import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import * as agents from "../../src/core/contracts/agents.ts";
import * as contracts from "../../src/core/contracts/mail.ts";

test("Delete forever erases every agent draft input beyond the first fifty receipts", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("history-erasure@example.test");
    const call = (path: string, method = "GET", body?: unknown) =>
      t.request(path, {
        cookie: owner.cookie,
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const boxes = contracts.listMailboxes.response.parse(
      await (await call("/api/mailboxes")).json(),
    );
    const input = {
      mailboxId: boxes.mailboxes[0]!.id,
      to: "recipient@example.test",
      subject: "Private history",
      text: "Private version 0",
    };
    const createInput = { ...input, requestId: crypto.randomUUID() };
    const response = await call("/api/agent/drafts", "POST", createInput);
    let lastEdit: Record<string, unknown> = {};
    assert.equal(response.status, 200, await response.clone().text());
    let receipt = agents.stageAgentDraft.response.parse(await response.json()).operation;
    for (let revision = 1; revision <= 50; revision++) {
      lastEdit = {
        ...input,
        text: `Private version ${revision}`,
        expectedRevision: receipt.appliedRevision,
        requestId: crypto.randomUUID(),
      };
      const edit = await call(`/api/agent/drafts/${receipt.id}`, "PUT", lastEdit);
      assert.equal(edit.status, 200, await edit.clone().text());
      receipt = agents.reviseAgentDraft.response.parse(await edit.json()).operation;
    }
    assert.equal((await call(`/api/mail/${receipt.id}`, "PATCH", { folder: "trash" })).status, 200);
    const deleted = await call(`/api/mail/${receipt.id}`, "DELETE");
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.deepEqual(contracts.deleteMailForever.response.parse(await deleted.json()), {
      deleted: false,
      more: true,
    });
    assert.equal((await call(`/api/mail/${receipt.id}`)).status, 200);
    const pending = await t.env.DB.prepare(
      "SELECT count(*) AS n FROM agent_draft_operation WHERE mail_id=? AND intent NOT LIKE 'expired-v1:%'",
    )
      .bind(receipt.id)
      .first<{ n: number }>();
    assert.equal(pending!.n, 1);
    const finished = await call(`/api/mail/${receipt.id}`, "DELETE");
    assert.equal(finished.status, 200, await finished.clone().text());
    assert.deepEqual(contracts.deleteMailForever.response.parse(await finished.json()), {
      deleted: true,
      more: false,
    });
    assert.equal((await call(`/api/mail/${receipt.id}`)).status, 404);
    const leaked = await t.env.DB.prepare(
      "SELECT count(*) AS n FROM agent_draft_operation WHERE mail_id=? AND intent NOT LIKE 'expired-v1:%'",
    )
      .bind(receipt.id)
      .first<{ n: number }>();
    assert.equal(leaked!.n, 0, "Permanent deletion must not retain later private draft inputs");
    for (const [path, method, body] of [
      ["/api/agent/drafts", "POST", createInput],
      [`/api/agent/drafts/${receipt.id}`, "PUT", lastEdit],
    ] as const) {
      const replay = await call(path, method, body);
      assert.equal(replay.status, 200);
      assert.equal(
        agents.stageAgentDraft.response.parse(await replay.json()).operation.available,
        false,
      );
      assert.equal((await call(path, method, { ...body, text: "Changed intent" })).status, 409);
    }
  } finally {
    await t.dispose();
  }
});

async function fixture() {
  const t = await createTestApp();
  const owner = await t.signUp("bounded-history@example.test");
  const call = (path: string, method = "GET", body?: unknown) =>
    t.request(path, {
      cookie: owner.cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const boxes = contracts.listMailboxes.response.parse(await (await call("/api/mailboxes")).json());
  const input = {
    mailboxId: boxes.mailboxes[0]!.id,
    to: "recipient@example.test",
    subject: "Retained choices",
    text: "Private input",
    requestId: crypto.randomUUID(),
  };
  const staged = await call("/api/agent/drafts", "POST", input);
  assert.equal(staged.status, 200);
  const receipt = agents.stageAgentDraft.response.parse(await staged.json()).operation;
  const source = (await t.env.DB.prepare("SELECT * FROM agent_draft_operation WHERE mail_id=?")
    .bind(receipt.id)
    .first())!;
  const seed = async (count: number, text?: string) => {
    for (let i = 0; i < count; i++)
      await t.env.DB.prepare(
        `INSERT INTO agent_draft_operation
      (id,user_id,organization_id,client_key,request_id,kind,intent,mail_id,applied_revision,created_at)
      VALUES(?,?,?,?,?,'edit',?,?,0,?)`,
      )
        .bind(
          crypto.randomUUID(),
          source.user_id,
          source.organization_id,
          source.client_key,
          crypto.randomUUID(),
          text ?? source.intent,
          receipt.id,
          Date.now(),
        )
        .run();
  };
  const raw = async () =>
    (await t.env.DB.prepare(
      "SELECT count(*) AS n FROM agent_draft_operation WHERE mail_id=? AND intent NOT LIKE 'expired-v1:%'",
    )
      .bind(receipt.id)
      .first<{ n: number }>())!.n;
  const trash = async () =>
    assert.equal((await call(`/api/mail/${receipt.id}`, "PATCH", { folder: "trash" })).status, 200);
  return { ...t, call, input, receipt, source, seed, raw, trash };
}

test("Empty trash shares the erasure budget and continues even when its first page deletes no messages", async () => {
  const t = await fixture();
  try {
    await t.seed(50);
    await t.trash();
    const first = await t.call("/api/mail/trash/empty", "POST", {
      workspaceId: t.source.organization_id,
    });
    assert.equal(first.status, 200, await first.clone().text());
    assert.deepEqual(await first.json(), { deleted: 0, kept: 0, more: true });
    assert.equal(await t.raw(), 1);
    const last = await t.call("/api/mail/trash/empty", "POST", {
      workspaceId: t.source.organization_id,
    });
    assert.deepEqual(await last.json(), { deleted: 1, kept: 0, more: false });
    assert.equal(await t.raw(), 0);
    const replay = await t.call("/api/agent/drafts", "POST", t.input);
    assert.equal(replay.status, 200);
    assert.equal(
      agents.stageAgentDraft.response.parse(await replay.json()).operation.available,
      false,
    );
    assert.equal(
      (
        await t.call("/api/agent/drafts", "POST", {
          ...t.input,
          text: "Changed",
        })
      ).status,
      409,
    );
  } finally {
    await t.dispose();
  }
});

test("retention keeps an incompletely scrubbed message and a restored message, then finishes after renewed eligibility", async () => {
  const t = await fixture();
  try {
    await t.seed(50);
    await t.trash();
    const { purgeExpiredMail } = await import("../../src/worker/mail-retention.ts");
    await t.env.DB.prepare("UPDATE mail SET folder_changed_at=1 WHERE id=?")
      .bind(t.receipt.id)
      .run();
    assert.deepEqual(await purgeExpiredMail(t.env), { deleted: 0, more: true });
    assert.equal(await t.raw(), 1);
    assert.equal(
      (await t.call(`/api/mail/${t.receipt.id}`, "PATCH", { folder: "inbox" })).status,
      200,
    );
    assert.deepEqual(await purgeExpiredMail(t.env), {
      deleted: 0,
      more: false,
    });
    assert.equal(await t.raw(), 1);
    await t.trash();
    await t.env.DB.prepare("UPDATE mail SET folder_changed_at=1 WHERE id=?")
      .bind(t.receipt.id)
      .run();
    assert.deepEqual(await purgeExpiredMail(t.env), {
      deleted: 1,
      more: false,
    });
    assert.equal(await t.raw(), 0);
  } finally {
    await t.dispose();
  }
});

test("erasure bounds UTF-8 input bytes across page reads and cleans young orphan history without touching live history", async () => {
  const t = await fixture();
  try {
    const { draftErasureBudget, retainedDraftIntentPage, DRAFT_ERASURE_BYTES } =
      await import("../../src/worker/agent-draft-retention.ts");
    const { expireAgentDraftIntents } = await import("../../src/worker/agent-drafts.ts");
    // Worst-case JSON escaping within the actual 100,000-code-unit body limit fits one page.
    const large = JSON.stringify({ ...t.input, text: "\u0000".repeat(100000) });
    await t.env.DB.prepare("UPDATE agent_draft_operation SET intent=? WHERE mail_id=?")
      .bind(large, t.receipt.id)
      .run();
    await t.seed(2, large);
    const budget = draftErasureBudget();
    const first = await retainedDraftIntentPage(t.env.DB, "mail_id=?", [t.receipt.id], budget);
    assert.equal(first.length, 1);
    assert.equal(first[0]!.bytes, Buffer.byteLength(large));
    assert.equal(budget.bytes, DRAFT_ERASURE_BYTES - Buffer.byteLength(large));
    // The same remaining request budget cannot materialize another large input.
    assert.equal(
      (await retainedDraftIntentPage(t.env.DB, "mail_id=?", [t.receipt.id], budget)).length,
      0,
    );
    assert.equal(
      await expireAgentDraftIntents(t.env),
      0,
      "Live young choices stay within their established retention window",
    );
    await t.env.DB.prepare("DELETE FROM mail WHERE id=?").bind(t.receipt.id).run();
    for (let i = 0; i < 3; i++) assert.equal(await expireAgentDraftIntents(t.env), 1);
    assert.equal(await expireAgentDraftIntents(t.env), 0);
    assert.equal(await t.raw(), 0);
  } finally {
    await t.dispose();
  }
});

test("a history inserted after the page read fences final deletion; a failed batch rolls every scrub back", async () => {
  const t = await fixture();
  try {
    await t.trash();
    const { deleteOne } = await import("../../src/worker/mail-deletion.ts");
    const original = t.env.DB;
    let inject = true;
    t.env.DB = new Proxy(original, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            if (inject) {
              inject = false;
              await t.seed(1);
            }
            return target.batch(statements);
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    assert.deepEqual(await deleteOne(t.env, String(t.source.organization_id), t.receipt.id), {
      deleted: false,
      more: true,
    });
    assert.equal(await t.raw(), 1);
    assert.equal((await t.call(`/api/mail/${t.receipt.id}`)).status, 200);
    t.env.DB = new Proxy(original, {
      get(target, key) {
        if (key === "batch")
          return (statements: D1PreparedStatement[]) =>
            target.batch([
              ...statements,
              target.prepare("INSERT INTO no_such_erasure_table VALUES(1)"),
            ]);
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(deleteOne(t.env, String(t.source.organization_id), t.receipt.id));
    assert.equal(
      await t.raw(),
      1,
      "The digest write must roll back with the failed final deletion",
    );
    t.env.DB = original;
    assert.equal((await t.call(`/api/mail/${t.receipt.id}`)).status, 200);
    assert.deepEqual(await deleteOne(t.env, String(t.source.organization_id), t.receipt.id), {
      deleted: true,
      more: false,
    });
    const replay = await t.call("/api/agent/drafts", "POST", t.input);
    assert.equal(
      agents.stageAgentDraft.response.parse(await replay.json()).operation.available,
      false,
    );
  } finally {
    await t.dispose();
  }
});

test("Empty trash spends one shared row budget across two messages and never reports remaining ready mail as kept", async () => {
  const t = await fixture();
  try {
    await t.seed(24);
    await t.trash();
    const second = await t.call("/api/agent/drafts", "POST", {
      ...t.input,
      requestId: crypto.randomUUID(),
      subject: "Second history",
    });
    const id = agents.stageAgentDraft.response.parse(await second.json()).operation.id;
    for (let i = 0; i < 26; i++)
      await t.env.DB.prepare(
        `INSERT INTO agent_draft_operation
      (id,user_id,organization_id,client_key,request_id,kind,intent,mail_id,applied_revision,created_at)
      VALUES(?,?,?,?,?,'edit',?,?,0,?)`,
      )
        .bind(
          crypto.randomUUID(),
          t.source.user_id,
          t.source.organization_id,
          t.source.client_key,
          crypto.randomUUID(),
          t.source.intent,
          id,
          Date.now(),
        )
        .run();
    assert.equal((await t.call(`/api/mail/${id}`, "PATCH", { folder: "trash" })).status, 200);
    const first = await t.call("/api/mail/trash/empty", "POST", {
      workspaceId: t.source.organization_id,
    });
    assert.deepEqual(await first.json(), { deleted: 1, kept: 0, more: true });
    const remaining = await t.env.DB.prepare(
      "SELECT count(*) AS n FROM agent_draft_operation WHERE intent NOT LIKE 'expired-v1:%'",
    ).first<{ n: number }>();
    assert.equal(remaining!.n, 2);
    assert.equal((await t.call(`/api/mail/${id}`)).status, 200);
    const last = await t.call("/api/mail/trash/empty", "POST", {
      workspaceId: t.source.organization_id,
    });
    assert.deepEqual(await last.json(), { deleted: 1, kept: 0, more: false });
  } finally {
    await t.dispose();
  }
});

test("retention reports remaining candidates when earlier deletions consume the exact shared history budget", async () => {
  const t = await fixture();
  try {
    await t.seed(24);
    await t.trash();
    for (const count of [24, 0]) {
      const response = await t.call("/api/agent/drafts", "POST", {
        ...t.input,
        requestId: crypto.randomUUID(),
        subject: `Remaining ${count}`,
      });
      const id = agents.stageAgentDraft.response.parse(await response.json()).operation.id;
      for (let i = 0; i < count; i++)
        await t.env.DB.prepare(`INSERT INTO agent_draft_operation
        (id,user_id,organization_id,client_key,request_id,kind,intent,mail_id,applied_revision,created_at)
        VALUES(?,?,?,?,?,'edit',?,?,0,?)`)
          .bind(
            crypto.randomUUID(),
            t.source.user_id,
            t.source.organization_id,
            t.source.client_key,
            crypto.randomUUID(),
            t.source.intent,
            id,
            Date.now(),
          )
          .run();
      assert.equal((await t.call(`/api/mail/${id}`, "PATCH", { folder: "trash" })).status, 200);
    }
    await t.env.DB.prepare("UPDATE mail SET folder_changed_at=1 WHERE folder='trash'").run();
    // Keep the one-operation candidate last, independently of random UUID ordering.
    await t.env.DB.prepare("UPDATE mail SET folder_changed_at=2 WHERE subject='Remaining 0'").run();
    const { purgeExpiredMail } = await import("../../src/worker/mail-retention.ts");
    assert.deepEqual(await purgeExpiredMail(t.env), { deleted: 2, more: true });
    assert.deepEqual(await purgeExpiredMail(t.env), { deleted: 1, more: false });
  } finally {
    await t.dispose();
  }
});
