import assert from "node:assert/strict";
import { test } from "node:test";
import * as contracts from "../../src/core/contracts/mail.ts";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { draftExpected } from "../support/draft.ts";
import { enrollFixtureAccountProtection } from "../support/account-protection.ts";
import { SERVICE_POLICY } from "../../src/core/contracts/service-policy.ts";

async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("draft-create-owner@example.test");
    const boxes = await t.request("/api/mailboxes", { cookie: owner.cookie });
    const box = contracts.listMailboxes.response.parse(await boxes.json()).mailboxes[0]!;
    const input = {
      requestId: crypto.randomUUID(),
      mailboxId: box.id,
      to: "recipient@example.test",
      cc: "copy@example.test",
      bcc: "hidden@example.test",
      subject: "One draft",
      text: "Keep this once.",
      replyToId: null,
    };
    const create = (body: unknown = input, cookie = owner.cookie) =>
      t.request("/api/mail/drafts", { cookie, method: "POST", body: JSON.stringify(body) });
    const result = async (response: Response) => {
      assert.equal(response.status, 201, await response.clone().text());
      return contracts.createDraft.response.parse(await response.json());
    };
    const check = (requestId = input.requestId, cookie = owner.cookie) =>
      t.request(`/api/mail/draft-creations/${requestId}`, { cookie });
    const cancel = (requestId = input.requestId, cookie = owner.cookie) =>
      t.request(`/api/mail/draft-creations/${requestId}/cancel`, {
        cookie,
        method: "POST",
        body: "{}",
      });
    const counts = async () => ({
      mail: (await t.env.DB.prepare("SELECT count(*) AS n FROM mail").first<{ n: number }>())!.n,
      creations: (await t.env.DB.prepare("SELECT count(*) AS n FROM mail_draft_creation").first<{
        n: number;
      }>())!.n,
    });
    return {
      ...t,
      owner,
      box,
      input,
      create,
      result,
      check,
      cancel,
      counts,
      db: createDb(t.env.DB),
    };
  });
}

test("keyed PUT shares the legacy receipt and validates its path before any creation", async () => {
  const t = await setup();
  try {
    const write = (requestId: string, cookie = t.owner.cookie) =>
      t.request(`/api/mail/draft-creations/${requestId}`, {
        cookie,
        method: "PUT",
        body: JSON.stringify(t.input),
      });
    assert.equal((await write("invalid")).status, 422);
    assert.equal((await write(t.input.requestId, "")).status, 401);
    const first = await t.result(await write(t.input.requestId));
    assert.equal(first.replayed, false);
    const replay = await t.result(await t.create());
    assert.equal(replay.replayed, true);
    assert.equal(replay.message.id, first.message.id);
    assert.deepEqual(await t.counts(), { mail: 1, creations: 1 });
  } finally {
    await t.dispose();
  }
});

test("create identity binds normalized choices and exact retries do not overwrite a later edit", async () => {
  const t = await setup();
  try {
    const first = await t.result(await t.create());
    assert.equal(first.replayed, false);
    const normalized = await t.result(
      await t.create({
        ...t.input,
        subject: "  One draft  ",
        requestId: t.input.requestId.toUpperCase(),
      }),
    );
    assert.equal(normalized.replayed, true);
    assert.equal(normalized.message.id, first.message.id);
    const edit = await t.request(`/api/mail/drafts/${first.message.id}`, {
      cookie: t.owner.cookie,
      method: "PUT",
      body: JSON.stringify({
        ...t.input,
        text: "Newer human text",
        expected: await draftExpected(t, first.message.id),
      }),
    });
    assert.equal(edit.status, 200, await edit.clone().text());
    const current = contracts.editDraft.response.parse(await edit.json()).message;
    const replay = await t.result(await t.create());
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.message, current);
    assert.equal((await t.create({ ...t.input, text: "Different request choices" })).status, 409);
    assert.deepEqual(await t.counts(), { mail: 1, creations: 1 });
  } finally {
    await t.dispose();
  }
});

for (const same of [true, false])
  test(`concurrent ${same ? "identical" : "different"} create choices retain one immutable receipt`, async () => {
    const t = await setup();
    try {
      const responses = await Promise.all([
        t.create(),
        t.create(same ? t.input : { ...t.input, text: "Competing text" }),
      ]);
      assert.deepEqual(responses.map((r) => r.status).sort(), same ? [201, 201] : [201, 409]);
      const winners = await Promise.all(responses.filter((r) => r.status === 201).map(t.result));
      assert.equal(new Set(winners.map((r) => r.message.id)).size, 1);
      assert.deepEqual(await t.counts(), { mail: 1, creations: 1 });
    } finally {
      await t.dispose();
    }
  });

test("cancellation is a positive fence against a delayed create and a repeated cancellation", async () => {
  const t = await setup();
  try {
    const first = await t.cancel();
    assert.equal(first.status, 200, await first.clone().text());
    const cancelled = contracts.draftCreationResult.parse(await first.json());
    assert.equal(cancelled.creation.state, "cancelled");
    assert.equal(cancelled.message, null);
    assert.equal((await t.create()).status, 409);
    assert.equal((await t.create({ ...t.input, text: "Changed late choices" })).status, 409);
    assert.deepEqual(
      contracts.draftCreationResult.parse(await (await t.cancel()).json()),
      cancelled,
    );
    assert.deepEqual(await t.counts(), { mail: 0, creations: 1 });
  } finally {
    await t.dispose();
  }
});

test("a create/cancel race has one winner and never deletes accepted mail", async () => {
  const t = await setup();
  try {
    const [created, cancel] = await Promise.all([t.create(), t.cancel()]);
    assert.equal(cancel.status, 200, await cancel.clone().text());
    const receipt = contracts.draftCreationResult.parse(await cancel.json());
    if (receipt.creation.state === "created") {
      assert.equal(created.status, 201, await created.clone().text());
      assert.ok(receipt.message);
      assert.equal((await t.result(created)).message.id, receipt.message.id);
      assert.deepEqual(await t.counts(), { mail: 1, creations: 1 });
    } else {
      assert.equal(created.status, 409, await created.clone().text());
      assert.deepEqual(await t.counts(), { mail: 0, creations: 1 });
    }
  } finally {
    await t.dispose();
  }
});

test("deleting accepted mail scrubs its fingerprint and leaves a non-resurrecting creation receipt", async () => {
  const t = await setup();
  try {
    const saved = await t.result(await t.create());
    await t.request(`/api/mail/${saved.message.id}`, {
      cookie: t.owner.cookie,
      method: "PATCH",
      body: JSON.stringify({ folder: "trash" }),
    });
    const removed = await t.request(`/api/mail/${saved.message.id}`, {
      cookie: t.owner.cookie,
      method: "DELETE",
    });
    assert.equal(removed.status, 200, await removed.clone().text());
    const receipt = contracts.draftCreationResult.parse(await (await t.check()).json());
    assert.equal(receipt.creation.state, "created");
    assert.equal(receipt.creation.mailId, saved.message.id);
    assert.equal(receipt.message, null);
    assert.equal(
      (await t.env.DB.prepare("SELECT input_hash AS hash FROM mail_draft_creation").first<{
        hash: string | null;
      }>())!.hash,
      null,
    );
    assert.equal((await t.create()).status, 409);
    assert.deepEqual(await t.counts(), { mail: 0, creations: 1 });
  } finally {
    await t.dispose();
  }
});

test("mailbox cascades clear the creation fingerprint without erasing its retry fence", async () => {
  const t = await setup();
  try {
    await t.result(await t.create());
    await t.env.DB.prepare("DELETE FROM mailbox WHERE id=?").bind(t.box.id).run();
    const row = await t.env.DB.prepare(
      "SELECT state,input_hash AS hash FROM mail_draft_creation",
    ).first<{ state: string; hash: string | null }>();
    assert.equal(row!.state, "created");
    assert.equal(row!.hash, null);
    assert.equal((await t.create()).status, 409);
    assert.deepEqual(await t.counts(), { mail: 0, creations: 1 });
  } finally {
    await t.dispose();
  }
});

function batchHook(raw: D1Database, action: () => Promise<void>, after = false): D1Database {
  let armed = true;
  return new Proxy(raw, {
    get(target, property) {
      if (property === "batch")
        return async (statements: D1PreparedStatement[]) => {
          if (!armed) return target.batch(statements);
          armed = false;
          if (!after) await action();
          const result = await target.batch(statements);
          if (after) await action();
          return result;
        };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("a committed create with a lost database reply recovers by read and exact retry", async () => {
  const t = await setup();
  try {
    t.env.DB = batchHook(
      t.env.DB,
      async () => {
        throw new Error("Synthetic lost commit receipt");
      },
      true,
    );
    assert.equal((await t.create()).status, 500);
    const checked = await t.check();
    assert.equal(checked.status, 200);
    const found = contracts.draftCreationResult.parse(await checked.json());
    assert.equal(found.creation.state, "created");
    assert.ok(found.message);
    const replay = await t.result(await t.create());
    assert.equal(replay.replayed, true);
    assert.equal(replay.message.id, found.message.id);
    assert.deepEqual(await t.counts(), { mail: 1, creations: 1 });
  } finally {
    await t.dispose();
  }
});

test("mail insert failure rolls back the receipt in the same D1 batch", async () => {
  const t = await setup();
  try {
    const raw = t.env.DB;
    t.env.DB = new Proxy(raw, {
      get(target, property) {
        if (property === "batch")
          return (statements: D1PreparedStatement[]) =>
            target.batch([...statements, target.prepare("SELECT * FROM missing_fixture_table")]);
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    assert.equal((await t.create()).status, 500);
    assert.deepEqual(await t.counts(), { mail: 0, creations: 0 });
  } finally {
    await t.dispose();
  }
});

for (const boundary of ["membership", "session", "mailbox"])
  test(`draft creation admission rechecks ${boundary} before committing either row`, async () => {
    const t = await setup();
    try {
      const raw = t.env.DB;
      t.env.DB = batchHook(raw, async () => {
        if (boundary === "membership")
          await raw
            .prepare(
              "DELETE FROM member WHERE organization_id=(SELECT organization_id FROM mailbox WHERE id=?)",
            )
            .bind(t.box.id)
            .run();
        else if (boundary === "session") await raw.prepare("UPDATE session SET expires_at=0").run();
        else await raw.prepare("DELETE FROM mailbox WHERE id=?").bind(t.box.id).run();
      });
      const response = await t.create();
      assert.equal(
        response.status,
        boundary === "mailbox" ? 409 : 403,
        await response.clone().text(),
      );
      assert.deepEqual(await t.counts(), { mail: 0, creations: 0 });
    } finally {
      await t.dispose();
    }
  });

test("creation reads, cancellation and validation keep their current user/workspace boundary", async () => {
  const t = await setup();
  try {
    const other = await t.signUp("draft-create-other@example.test");
    await t.result(await t.create());
    assert.equal((await t.check(t.input.requestId, other.cookie)).status, 404);
    const otherCancel = await t.cancel(t.input.requestId, other.cookie);
    assert.equal(otherCancel.status, 200);
    assert.equal(
      contracts.draftCreationResult.parse(await otherCancel.json()).creation.state,
      "cancelled",
    );
    assert.equal((await t.check(t.input.requestId, "")).status, 401);
    const { requestId: _id, ...body } = t.input;
    assert.equal((await t.create(body)).status, 422);
    const wire = JSON.stringify(
      contracts.draftCreationResult.parse(await (await t.check()).json()),
    );
    for (const field of ["input_hash", "inputHash", "organizationId", "userId"])
      assert.equal(wire.includes(field), false);
    const log = JSON.stringify(t.logs);
    assert.equal(log.includes(t.input.text), false);
    assert.equal(log.includes(t.input.bcc), false);
  } finally {
    await t.dispose();
  }
});

test("a held private creation read cannot publish after membership revocation", async () => {
  const t = await setup();
  try {
    await t.result(await t.create());
    const raw = t.env.DB;
    let held = false;
    function wrap(statement: D1PreparedStatement, query: string): D1PreparedStatement {
      return new Proxy(statement, {
        get(target, key) {
          if (key === "bind") return (...args: unknown[]) => wrap(target.bind(...args), query);
          if (
            (key === "raw" || key === "all" || key === "first") &&
            query.includes('from "mail_draft_creation"')
          )
            return async (...args: unknown[]) => {
              const result = await Reflect.apply(Reflect.get(target, key), target, args);
              if (!held) {
                held = true;
                await raw
                  .prepare(
                    "DELETE FROM member WHERE organization_id=(SELECT organization_id FROM mailbox WHERE id=?)",
                  )
                  .bind(t.box.id)
                  .run();
              }
              return result;
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }
    t.env.DB = new Proxy(raw, {
      get(target, key) {
        if (key === "prepare") return (query: string) => wrap(target.prepare(query), query);
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const response = await t.check();
    assert.equal(held, true);
    assert.equal(response.status, 403);
    assert.equal((await response.text()).includes(t.input.text), false);
  } finally {
    await t.dispose();
  }
});

test("current MFA authority gates draft creation without a new sensitive-action proof", async () => {
  const t = await setup();
  try {
    const verified = await t.verifyEmail("draft-create-owner@example.test", t.owner.cookie);
    t.owner.cookie = await enrollFixtureAccountProtection(t, verified, "correct-horse-battery");
    await t.result(await t.create());
    const raw = t.env.DB;
    t.env.DB = batchHook(raw, async () => {
      await raw.prepare("UPDATE account_security SET epoch=epoch+1").run();
    });
    assert.equal((await t.create({ ...t.input, requestId: crypto.randomUUID() })).status, 403);
    assert.deepEqual(await t.counts(), { mail: 1, creations: 1 });
  } finally {
    await t.dispose();
  }
});

test("a reply parent changed during preparation refuses both creation rows", async () => {
  const t = await setup();
  try {
    const parent = await t.result(await t.create({ ...t.input, requestId: crypto.randomUUID() }));
    const raw = t.env.DB;
    t.env.DB = batchHook(raw, async () => {
      await raw
        .prepare(
          "UPDATE mail SET send_revision=send_revision+1, rfc_message_id='<changed@example.test>' WHERE id=?",
        )
        .bind(parent.message.id)
        .run();
    });
    assert.equal((await t.create({ ...t.input, replyToId: parent.message.id })).status, 409);
    assert.deepEqual(await t.counts(), { mail: 1, creations: 1 });
  } finally {
    await t.dispose();
  }
});

test("a quota refusal leaves no creation receipt and cancellation can retire that missing request", async () => {
  const t = await setup();
  try {
    await t.env.DB.prepare(`INSERT INTO mail_attachment(id,organization_id,object_key,filename,content_type,disposition,size,sha256,state,created_at)
      SELECT 'quota',organization_id,'attachments/quota','large.bin','application/octet-stream','attachment',?,'fixture','ready',0 FROM mailbox WHERE id=?`)
      .bind(SERVICE_POLICY.workspaceStorageBytes, t.box.id)
      .run();
    assert.equal((await t.create()).status, 413);
    assert.deepEqual(await t.counts(), { mail: 0, creations: 0 });
    assert.equal((await t.check()).status, 404);
    assert.equal((await t.cancel()).status, 200);
    assert.equal((await t.create()).status, 409);
    assert.deepEqual(await t.counts(), { mail: 0, creations: 1 });
  } finally {
    await t.dispose();
  }
});
