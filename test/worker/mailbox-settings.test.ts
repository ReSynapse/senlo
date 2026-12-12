import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mailbox, member, session } from "../../src/worker/db/schema/index.ts";
import { listMailboxes } from "../../src/core/contracts/mail.ts";
import {
  AUTO_REPLY_BODY_MAX_LENGTH,
  SIGNATURE_MAX_LENGTH,
  listMailboxSettings,
  updateAutoReply,
  updateSignature,
} from "../../src/core/contracts/mailbox-settings.ts";

async function setup() {
  const t = await createTestApp();
  const owner = await t.signUp(`settings-owner-${crypto.randomUUID()}@example.test`),
    stranger = await t.signUp(`settings-stranger-${crypto.randomUUID()}@example.test`);
  const db = createDb(t.env.DB);
  const boxes = async (cookie: string) =>
    listMailboxes.response.parse(await (await t.request("/api/mailboxes", { cookie })).json())
      .mailboxes;
  const [own] = await boxes(owner.cookie),
    [foreign] = await boxes(stranger.cookie);
  assert.ok(own && foreign);
  const list = async (cookie: string) => {
    const response = await t.request("/api/mailbox-settings", { cookie });
    assert.equal(response.status, 200);
    return listMailboxSettings.response.parse(await response.json()).mailboxes;
  };
  const put = (cookie: string | undefined, id: string, part: string, body: unknown) =>
    t.request(`/api/mailbox-settings/${id}/${part}`, {
      method: "PUT",
      ...(cookie ? { cookie } : {}),
      body: JSON.stringify(body),
    });
  const reply = (overrides: Record<string, unknown> = {}) => ({
    revision: 0,
    enabled: true,
    subject: "Away",
    body: "I am away until Monday.",
    startsAt: null,
    endsAt: null,
    timezone: "Europe/Brussels",
    ...overrides,
  });
  return { t, db, owner, stranger, own, foreign, list, put, reply, boxes };
}

test("a signature is saved per mailbox, normalised, listed with the mailbox and closed to other workspaces", async () => {
  const s = await setup();
  try {
    assert.equal((await s.t.request("/api/mailbox-settings")).status, 401);
    assert.equal((await s.put(undefined, s.own.id, "signature", { signature: "x" })).status, 401);
    const [initial] = await s.list(s.owner.cookie);
    assert.equal(initial!.signature, "");
    assert.equal(initial!.canEdit, true);
    assert.equal(initial!.autoReply.enabled, false);
    assert.equal(s.own.signature, "");

    const saved = await s.put(s.owner.cookie, s.own.id, "signature", {
      signature: "  Alex Example  \r\nReSynapse\t\n\n",
    });
    assert.equal(saved.status, 200);
    assert.equal(
      updateSignature.response.parse(await saved.json()).settings.signature,
      "Alex Example\nReSynapse",
    );
    assert.equal((await s.boxes(s.owner.cookie))[0]!.signature, "Alex Example\nReSynapse");

    const signatureLogoUrl = "https://resynapse.example.test/logo.webp";
    const withLogo = await s.put(s.owner.cookie, s.own.id, "signature", {
      signature: "Alex Example\nReSynapse",
      signatureLogoUrl,
    });
    assert.equal(withLogo.status, 200);
    assert.equal(
      updateSignature.response.parse(await withLogo.json()).settings.signatureLogoUrl,
      signatureLogoUrl,
    );
    assert.equal((await s.boxes(s.owner.cookie))[0]!.signatureLogoUrl, signatureLogoUrl);
    assert.equal((await s.boxes(s.stranger.cookie))[0]!.signatureLogoUrl, null);

    // Validation: bounded, no control characters, no unknown fields.
    for (const body of [
      { signature: "x".repeat(SIGNATURE_MAX_LENGTH + 1) },
      { signature: "bell\u0007" },
      { signature: "ok", extra: true },
      { signature: "ok", signatureLogoUrl: "http://example.test/logo.png" },
      { signature: "ok", signatureLogoUrl: "https://user:secret@example.test/logo.png" },
      { signature: "", signatureLogoUrl },
      {},
    ])
      assert.equal((await s.put(s.owner.cookie, s.own.id, "signature", body)).status, 422);

    // Another workspace's mailbox does not exist for this caller, either way round.
    assert.equal(
      (await s.put(s.owner.cookie, s.foreign.id, "signature", { signature: "mine now" })).status,
      404,
    );
    assert.equal((await s.put(s.stranger.cookie, s.own.id, "auto-reply", s.reply())).status, 404);
    assert.equal((await s.boxes(s.stranger.cookie))[0]!.signature, "");
    assert.equal((await s.list(s.stranger.cookie)).length, 1);

    // Empty removes it.
    assert.equal(
      (await s.put(s.owner.cookie, s.own.id, "signature", { signature: "  " })).status,
      200,
    );
    const [cleared] = await s.list(s.owner.cookie);
    assert.equal(cleared!.signature, "");
    assert.equal(cleared!.signatureLogoUrl, null);
  } finally {
    await s.t.dispose();
  }
});

test("the configured company address is preferred only within its own workspace", async () => {
  const s = await setup();
  try {
    const [personal] = await s.db.select().from(mailbox).where(eq(mailbox.id, s.own.id));
    const company = {
      id: crypto.randomUUID(),
      organizationId: personal!.organizationId,
      address: "company@example.test",
      name: "Company",
    };
    await s.db.insert(mailbox).values(company);
    s.t.env.WORKSPACE_OWNER_EMAIL = company.address;

    const [first, second] = await s.boxes(s.owner.cookie);
    assert.equal(first!.id, company.id);
    assert.equal(second!.id, s.own.id);
    const getSettings = async (cookie: string) =>
      listMailboxSettings.response.parse(
        await (await s.t.request("/api/mailbox-settings", { cookie })).json(),
      );
    const own = await getSettings(s.owner.cookie);
    assert.equal(own.preferredMailboxId, company.id);
    assert.equal(own.mailboxes.find((box) => box.yours)?.mailboxId, s.own.id);
    assert.equal((await getSettings(s.stranger.cookie)).preferredMailboxId, undefined);
    assert.deepEqual(
      (await s.boxes(s.stranger.cookie)).map((box) => box.id),
      [s.foreign.id],
    );
  } finally {
    await s.t.dispose();
  }
});

test("an automatic reply saves under its reviewed revision and validates its text and dates", async () => {
  const s = await setup();
  try {
    for (const body of [
      s.reply({ body: "  " }), // on without a reply
      s.reply({ subject: "two\nlines" }),
      s.reply({ body: "x".repeat(AUTO_REPLY_BODY_MAX_LENGTH + 1) }),
      s.reply({ startsAt: 2_000, endsAt: 1_000 }),
      s.reply({ timezone: "Mars/Olympus Mons" }),
      s.reply({ revision: -1 }),
      s.reply({ extra: 1 }),
    ])
      assert.equal((await s.put(s.owner.cookie, s.own.id, "auto-reply", body)).status, 422);

    const now = Date.now();
    const first = await s.put(
      s.owner.cookie,
      s.own.id,
      "auto-reply",
      s.reply({ startsAt: now - 1_000, endsAt: now + 60_000 }),
    );
    assert.equal(first.status, 200);
    const saved = updateAutoReply.response.parse(await first.json()).settings.autoReply;
    assert.deepEqual(
      { ...saved },
      {
        revision: 1,
        enabled: true,
        subject: "Away",
        body: "I am away until Monday.",
        startsAt: now - 1_000,
        endsAt: now + 60_000,
        timezone: "Europe/Brussels",
        active: true,
      },
    );
    // A save from the earlier review is refused and changes nothing.
    assert.equal(
      (await s.put(s.owner.cookie, s.own.id, "auto-reply", s.reply({ body: "Stale" }))).status,
      409,
    );
    // Outside its dates it is on but not active; off may keep an empty reply.
    const later = await s.put(
      s.owner.cookie,
      s.own.id,
      "auto-reply",
      s.reply({ revision: 1, startsAt: now + 60_000, endsAt: null }),
    );
    assert.equal(
      updateAutoReply.response.parse(await later.json()).settings.autoReply.active,
      false,
    );
    const off = await s.put(
      s.owner.cookie,
      s.own.id,
      "auto-reply",
      s.reply({ revision: 2, enabled: false, subject: "", body: "" }),
    );
    assert.equal(off.status, 200);
    const [stored] = await s.db.select().from(mailbox).where(eq(mailbox.id, s.own.id));
    assert.equal(stored!.autoReplyEnabled, false);
    assert.equal(stored!.autoReplyRevision, 3);
    assert.ok(stored!.autoReplyBy);
  } finally {
    await s.t.dispose();
  }
});

test("members read mailbox settings; only the mailbox's person, owners and admins change them", async () => {
  const s = await setup();
  try {
    const [box] = await s.db.select().from(mailbox).where(eq(mailbox.id, s.own.id));
    const [teammate] = await s.db
      .select({ userId: member.userId })
      .from(member)
      .where(
        eq(
          member.organizationId,
          (await s.db.select().from(mailbox).where(eq(mailbox.id, s.foreign.id)))[0]!
            .organizationId,
        ),
      );
    const joined = {
      id: crypto.randomUUID(),
      organizationId: box!.organizationId,
      userId: teammate!.userId,
      role: "member",
      createdAt: new Date(),
    };
    await s.db.insert(member).values(joined);
    await s.db
      .update(session)
      .set({ activeOrganizationId: box!.organizationId })
      .where(eq(session.userId, teammate!.userId));
    await s.put(s.owner.cookie, s.own.id, "signature", { signature: "Owner" });

    const [seen] = await s.list(s.stranger.cookie);
    assert.equal(seen!.signature, "Owner");
    assert.equal(seen!.canEdit, false);
    assert.equal(
      (await s.put(s.stranger.cookie, s.own.id, "signature", { signature: "Member" })).status,
      403,
    );
    assert.equal((await s.put(s.stranger.cookie, s.own.id, "auto-reply", s.reply())).status, 403);
    assert.equal((await s.list(s.owner.cookie))[0]!.signature, "Owner");
    assert.equal((await s.list(s.owner.cookie))[0]!.autoReply.enabled, false);

    // A shared mailbox handed to the member is theirs to change; so is anything for an admin.
    await s.db.update(mailbox).set({ userId: teammate!.userId }).where(eq(mailbox.id, s.own.id));
    assert.equal((await s.list(s.stranger.cookie))[0]!.canEdit, true);
    assert.equal(
      (await s.put(s.stranger.cookie, s.own.id, "signature", { signature: "Member" })).status,
      200,
    );
    assert.equal(
      (await s.put(s.owner.cookie, s.own.id, "signature", { signature: "Owner again" })).status,
      200,
    );
    await s.db.update(mailbox).set({ userId: null }).where(eq(mailbox.id, s.own.id));
    await s.db.update(member).set({ role: "admin" }).where(eq(member.id, joined.id));
    assert.equal((await s.put(s.stranger.cookie, s.own.id, "auto-reply", s.reply())).status, 200);
  } finally {
    await s.t.dispose();
  }
});
