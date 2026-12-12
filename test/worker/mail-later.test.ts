import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { finishFixtureSetup } from "../support/fixture-setup.ts";
import { sendInput } from "../support/send.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox, mailSendAttempt, member } from "../../src/worker/db/schema/index.ts";
import { dispatchDueHeldSends, dispatchHeldSend } from "../../src/worker/mail-later.ts";
import type { OutgoingEmail } from "../../src/worker/email/index.ts";

type Message = typeof mail.$inferSelect;

async function setup() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const owner = await t.signUp("later-owner@example.test"),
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
        to: "later@remote.example.test",
        subject: "Later",
        text: "Held for a moment.",
        ...overrides,
      });
      assert.equal(response.status, 201, await response.clone().text());
      return ((await response.json()) as { message: Message }).message;
    };
    const incoming = async (overrides: Partial<typeof mail.$inferInsert> = {}) => {
      const [row] = await db
        .insert(mail)
        .values({
          id: crypto.randomUUID(),
          organizationId: box.organizationId,
          mailboxId: box.id,
          from: "friend@remote.example.test",
          to: box.address,
          subject: "Hello",
          text: "Body",
          source: "inbound",
          receivedAt: new Date(Date.now() - 60_000).toISOString(),
          ...overrides,
        })
        .returning();
      return row!;
    };
    const capture: OutgoingEmail[] = [];
    const sender = {
      provider: "test",
      async send(message: OutgoingEmail) {
        capture.push(message);
      },
    };
    const read = async (id: string) =>
      (await db.select().from(mail).where(eq(mail.id, id)).limit(1))[0]!;
    const list = async (query: string) =>
      ((await (await call(`/api/mail?${query}`)).json()) as { messages: Message[] }).messages.map(
        (m) => m.id,
      );
    const ownerId = (
      await db.select().from(member).where(eq(member.organizationId, box.organizationId))
    )[0]!.userId;
    return { ...t, owner, ownerId, db, box, call, draft, incoming, capture, sender, read, list };
  });
}

test("a held send leaves Drafts, cannot be edited and sends once when due", async () => {
  const t = await setup();
  try {
    const draft = await t.draft();
    const input = await sendInput(t, draft.id);
    const held = await t.call(`/api/mail/${draft.id}/schedule`, "POST", {
      ...input,
      sendAt: Date.now() + 60_000,
    });
    assert.equal(held.status, 200, await held.clone().text());
    const { message } = (await held.json()) as { message: Message };
    assert.equal(message.deliveryState, "scheduled");
    assert.ok(message.scheduledSendAt! > Date.now());
    // The response allowlist keeps who scheduled it and the intent server-side.
    assert.equal("scheduledBy" in message, false);
    assert.equal("scheduledSendIntent" in message, false);

    assert.deepEqual(await t.list("folder=drafts"), []);
    assert.deepEqual(await t.list("scheduled=true"), [draft.id]);

    // Replaying the same request returns the held draft.
    const replay = await t.call(`/api/mail/${draft.id}/schedule`, "POST", {
      ...input,
      sendAt: Date.now() + 60_000,
    });
    assert.equal(replay.status, 200);

    const edit = await t.call(`/api/mail/drafts/${draft.id}`, "PUT", {
      mailboxId: t.box.id,
      to: "changed@remote.example.test",
      subject: "Later",
      text: "Changed",
      expected: {
        mailboxId: t.box.id,
        to: draft.to,
        cc: "",
        bcc: "",
        subject: draft.subject,
        text: draft.text,
        replyToId: null,
      },
    });
    assert.equal(edit.status, 409);

    // Not due: the dispatcher leaves it held.
    assert.equal(await dispatchHeldSend(t.env, t.box.organizationId, draft.id), "early");
    assert.equal(t.capture.length, 0);

    const due = await dispatchDueHeldSends(t.env, { now: Date.now() + 61_000 });
    assert.equal(due.due, 1);
    const [attempt] = await t.db
      .select()
      .from(mailSendAttempt)
      .where(eq(mailSendAttempt.id, input.intentId));
    assert.equal(attempt?.state, "accepted");
    assert.equal(attempt?.initiatedBy, t.ownerId);
    const sent = await t.read(draft.id);
    assert.equal(sent.folder, "sent");
    assert.equal(sent.deliveryState, "sent");
    assert.equal(sent.scheduledSendIntent, null);

    // Another pass finds nothing to do.
    assert.equal((await dispatchDueHeldSends(t.env, { now: Date.now() + 120_000 })).due, 0);
    assert.equal(await dispatchHeldSend(t.env, t.box.organizationId, draft.id), "gone");
  } finally {
    await t.dispose();
  }
});

test("undo returns a held send to Drafts and a late dispatch does nothing", async () => {
  const t = await setup();
  try {
    const draft = await t.draft();
    const input = await sendInput(t, draft.id);
    await t.call(`/api/mail/${draft.id}/schedule`, "POST", {
      ...input,
      sendAt: Date.now() + 10_000,
    });
    const undo = await t.call(`/api/mail/${draft.id}/schedule/cancel`, "POST", {});
    assert.equal(undo.status, 200, await undo.clone().text());
    const { message } = (await undo.json()) as { message: Message };
    assert.equal(message.deliveryState, "idle");
    assert.equal(message.folder, "drafts");
    assert.equal(message.scheduledSendAt, null);
    assert.ok(message.sendRevision > input.revision + 1);
    assert.equal(
      await dispatchHeldSend(t.env, t.box.organizationId, draft.id, { now: Date.now() + 20_000 }),
      "gone",
    );
    assert.equal((await t.db.select().from(mailSendAttempt)).length, 0);
    // Undo twice is harmless; the draft is already back.
    assert.equal((await t.call(`/api/mail/${draft.id}/schedule/cancel`, "POST", {})).status, 200);
    // It sends again with a fresh request once edited or as is.
    const again = await t.call(`/api/mail/${draft.id}/send`, "POST", await sendInput(t, draft.id));
    assert.equal(again.status, 200, await again.clone().text());
  } finally {
    await t.dispose();
  }
});

test("undo after the send was claimed is refused", async () => {
  const t = await setup();
  try {
    const draft = await t.draft();
    await t.call(`/api/mail/${draft.id}/schedule`, "POST", {
      ...(await sendInput(t, draft.id)),
      sendAt: Date.now(),
    });
    assert.equal(
      await dispatchHeldSend(t.env, t.box.organizationId, draft.id, { capture: t.sender }),
      "sent",
    );
    const late = await t.call(`/api/mail/${draft.id}/schedule/cancel`, "POST", {});
    assert.equal(late.status, 409);
    assert.match(await late.text(), /already sending/);
  } finally {
    await t.dispose();
  }
});

test("send now claims a held send in the request", async () => {
  const t = await setup();
  try {
    const draft = await t.draft();
    await t.call(`/api/mail/${draft.id}/schedule`, "POST", {
      ...(await sendInput(t, draft.id)),
      sendAt: Date.now() + 3_600_000,
    });
    const now = await t.call(`/api/mail/${draft.id}/schedule/send-now`, "POST", {});
    assert.equal(now.status, 200, await now.clone().text());
    const { message } = (await now.json()) as { message: Message };
    assert.equal(message.folder, "sent");
    assert.equal(t.outbox.filter((m) => m.template === "user-message").length, 1);
  } finally {
    await t.dispose();
  }
});

test("a held send whose scheduler left returns to Drafts with the reason", async () => {
  const t = await setup();
  try {
    const draft = await t.draft();
    await t.call(`/api/mail/${draft.id}/schedule`, "POST", {
      ...(await sendInput(t, draft.id)),
      sendAt: Date.now(),
    });
    await t.db.delete(member).where(eq(member.userId, t.ownerId));
    assert.equal(
      await dispatchHeldSend(t.env, t.box.organizationId, draft.id, { capture: t.sender }),
      "returned",
    );
    const row = await t.read(draft.id);
    assert.equal(row.deliveryState, "idle");
    assert.equal(row.folder, "drafts");
    assert.ok(row.scheduledSendError);
    assert.equal(t.capture.length, 0);
  } finally {
    await t.dispose();
  }
});

test("scheduling refuses changed drafts, unsendable drafts and far-off times", async () => {
  const t = await setup();
  try {
    const draft = await t.draft();
    const input = await sendInput(t, draft.id);
    const stale = await t.call(`/api/mail/${draft.id}/schedule`, "POST", {
      ...input,
      revision: input.revision + 5,
      sendAt: Date.now() + 1000,
    });
    assert.equal(stale.status, 409);
    const far = await t.call(`/api/mail/${draft.id}/schedule`, "POST", {
      ...input,
      sendAt: Date.now() + 400 * 24 * 60 * 60 * 1000,
    });
    assert.equal(far.status, 422);
    const empty = await t.draft({ to: "", subject: "" });
    const unsendable = await t.call(`/api/mail/${empty.id}/schedule`, "POST", {
      ...(await sendInput(t, empty.id)),
      sendAt: Date.now() + 1000,
    });
    assert.equal(unsendable.status, 422);
    const message = await t.incoming();
    const notDraft = await t.call(`/api/mail/${message.id}/schedule`, "POST", {
      intentId: crypto.randomUUID(),
      revision: 0,
      sendAt: Date.now() + 1000,
    });
    assert.equal(notDraft.status, 409);
  } finally {
    await t.dispose();
  }
});
