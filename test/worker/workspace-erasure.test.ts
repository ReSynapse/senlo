import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  driveItem,
  driveVersion,
  mailAttachment,
  mailbox,
  member,
  organization,
  user,
} from "../../src/worker/db/schema/index.ts";
import { workspaceObject } from "../../src/worker/object-encryption.ts";
import { replayStatements } from "../../src/worker/restore-replay.ts";
import { sweepAutoReplies } from "../../src/worker/mail-auto-reply.ts";
import { listMailboxSettings } from "../../src/core/contracts/mailbox-settings.ts";
import { accountErasureStatements } from "../../src/worker/restore-replay.ts";
import { journalEntries, outboxCount } from "../support/erasure-journal.ts";
import { retiredAt } from "../support/object-purge.ts";

type Fixture = Awaited<ReturnType<typeof createTestApp>>;

async function userId(t: Fixture, email: string) {
  const [row] = await createDb(t.env.DB).select().from(user).where(eq(user.email, email));
  return row!.id;
}
async function workspaceOf(t: Fixture, id: string) {
  const [row] = await createDb(t.env.DB).select().from(member).where(eq(member.userId, id));
  return row!.organizationId;
}

/** A stored Drive file: an item, one version and its bytes. */
async function driveFile(t: Fixture, org: string, owner: string | null) {
  const id = crypto.randomUUID(),
    version = crypto.randomUUID(),
    key = `drive/${version}`,
    now = Date.now();
  const db = createDb(t.env.DB);
  await db.insert(driveItem).values({
    id,
    organizationId: org,
    ownerUserId: owner,
    kind: "file",
    name: "Private notes.txt",
    type: "text/plain",
    state: "ready",
    currentVersionId: version,
    requestId: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(driveVersion).values({
    id: version,
    organizationId: org,
    itemId: id,
    objectKey: key,
    size: 3,
    sha256: "0".repeat(64),
    state: "ready",
    createdAt: now,
  });
  await t.env.MAIL_FILES!.put(key, new Uint8Array([1, 2, 3]), {
    customMetadata: workspaceObject(org),
  });
  return { id, key };
}
const items = async (t: Fixture, org: string) =>
  (await createDb(t.env.DB).select().from(driveItem).where(eq(driveItem.organizationId, org))).map(
    (row) => row.id,
  );

/** An owner with a shared workspace and a member who has their own files there. */
async function team(t: Fixture, prefix: string) {
  const owner = await t.signUp(`${prefix}-owner@example.test`, "Owner");
  const mate = await t.signUp(`${prefix}-mate@example.test`, "Mate");
  const ownerId = await userId(t, `${prefix}-owner@example.test`),
    mateId = await userId(t, `${prefix}-mate@example.test`),
    org = await workspaceOf(t, ownerId);
  await createDb(t.env.DB).insert(member).values({
    id: crypto.randomUUID(),
    organizationId: org,
    userId: mateId,
    role: "member",
    createdAt: new Date(),
  });
  const mine = await driveFile(t, org, mateId),
    ownerFile = await driveFile(t, org, ownerId),
    shared = await driveFile(t, org, null);
  return { owner, mate, ownerId, mateId, org, mine, ownerFile, shared };
}

test("removing a member deletes their own Drive files with a journal row and keeps everyone else's", async () => {
  const t = await createTestApp();
  try {
    const w = await team(t, "removed");
    const removed = await t.request("/api/auth/organization/remove-member", {
      method: "POST",
      cookie: w.owner.cookie,
      body: JSON.stringify({ memberIdOrEmail: "removed-mate@example.test", organizationId: w.org }),
    });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.deepEqual((await items(t, w.org)).sort(), [w.ownerFile.id, w.shared.id].sort());
    assert.ok(await retiredAt(t.env, w.mine.key));
    assert.equal(await retiredAt(t.env, w.ownerFile.key), null);
    assert.equal(await retiredAt(t.env, w.shared.key), null);
    const journalled = await journalEntries(t.env);
    assert.deepEqual(
      journalled.map((entry) => [entry.kind, entry.organizationId, entry.userId]),
      [["member_removed", w.org, w.mateId]],
    );
    assert.equal(await outboxCount(t.env), 0);

    // A Time Travel restore brings the membership and files back; replay removes them again.
    const db = createDb(t.env.DB);
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: w.org,
      userId: w.mateId,
      role: "member",
      createdAt: new Date(),
    });
    const again = await driveFile(t, w.org, w.mateId);
    for (const step of replayStatements(journalled[0]!, Date.now()))
      await t.env.DB.prepare(step.sql)
        .bind(...step.params)
        .run();
    assert.equal(
      (await db.select().from(member).where(eq(member.userId, w.mateId))).filter(
        (row) => row.organizationId === w.org,
      ).length,
      0,
    );
    assert.ok(!(await items(t, w.org)).includes(again.id));
    assert.equal(await retiredAt(t.env, again.key), journalled[0]!.committedAt);
  } finally {
    await t.dispose();
  }
});

test("workspace deletion retires every stored file and journals in the same batch", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("wipe-owner@example.test", "Wipe");
    const created = await t.request("/api/auth/organization/create", {
      method: "POST",
      cookie: owner.cookie,
      body: JSON.stringify({ name: "Doomed", slug: "doomed-workspace" }),
    });
    assert.equal(created.status, 200, await created.clone().text());
    const org = ((await created.json()) as { id: string }).id;
    const ownerId = await userId(t, "wipe-owner@example.test");
    const personal = await driveFile(t, org, ownerId),
      shared = await driveFile(t, org, null),
      attachmentKey = `attachments/${crypto.randomUUID()}`;
    await createDb(t.env.DB)
      .insert(mailAttachment)
      .values({
        id: crypto.randomUUID(),
        organizationId: org,
        objectKey: attachmentKey,
        filename: "file.bin",
        disposition: "attachment",
        type: "application/octet-stream",
        size: 3,
        sha256: "0".repeat(64),
        state: "ready",
        createdAt: Date.now(),
      });
    const deleted = await t.request("/api/auth/organization/delete", {
      method: "POST",
      cookie: mergeCookies(owner.cookie, created),
      body: JSON.stringify({ organizationId: org }),
    });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    const db = createDb(t.env.DB);
    assert.equal((await db.select().from(organization).where(eq(organization.id, org))).length, 0);
    for (const key of [personal.key, shared.key, attachmentKey])
      assert.ok(await retiredAt(t.env, key), key);
    const journalled = await journalEntries(t.env);
    assert.deepEqual(
      journalled.map((entry) => [entry.kind, entry.organizationId]),
      [["workspace_deleted", org]],
    );
    // A refused deletion writes nothing (it is not the caller's workspace).
    const other = await t.signUp("wipe-other@example.test", "Other");
    const otherOrg = await workspaceOf(t, await userId(t, "wipe-other@example.test"));
    const refused = await t.request("/api/auth/organization/delete", {
      method: "POST",
      cookie: owner.cookie,
      body: JSON.stringify({ organizationId: otherOrg }),
    });
    assert.notEqual(refused.status, 200);
    assert.equal((await journalEntries(t.env)).length, 1);
    assert.ok(other.cookie);
  } finally {
    await t.dispose();
  }
});

/** The mate's own address in the shared workspace with a signature, and an
 * automatic reply the mate saved on the owner's shared address. */
async function mateSettings(t: Fixture, org: string, mateId: string) {
  const db = createDb(t.env.DB),
    own = crypto.randomUUID(),
    shared = crypto.randomUUID(),
    tag = crypto.randomUUID().slice(0, 8);
  // A workspace has one personal address; here it is the mate's.
  await db.update(mailbox).set({ userId: null }).where(eq(mailbox.organizationId, org));
  await db.insert(mailbox).values([
    {
      id: own,
      organizationId: org,
      userId: mateId,
      address: `mate-${tag}@example.test`,
      name: "Mate",
      signature: "Mate\nSales",
    },
    {
      id: shared,
      organizationId: org,
      userId: null,
      address: `hello-${tag}@example.test`,
      name: "Hello",
      signature: "The team",
      autoReplyEnabled: true,
      autoReplyBody: "Away",
      autoReplyRevision: 1,
      autoReplyBy: mateId,
    },
  ]);
  const read = async () => {
    const rows = await db.select().from(mailbox).where(eq(mailbox.organizationId, org));
    return {
      own: rows.find((row) => row.id === own)!,
      shared: rows.find((row) => row.id === shared)!,
    };
  };
  return { own, shared, read };
}

test("a removed member's automatic reply is switched off and their own address loses their signature, in the removal batch and on replay", async () => {
  const t = await createTestApp();
  try {
    const w = await team(t, "reply-removed");
    await t.request("/api/mailboxes", { cookie: w.owner.cookie });
    const boxes = await mateSettings(t, w.org, w.mateId);
    const before = await boxes.read();
    assert.equal(before.shared.autoReplyEnabled, true);
    assert.equal(before.own.userId, w.mateId);
    const removed = await t.request("/api/auth/organization/remove-member", {
      method: "POST",
      cookie: w.owner.cookie,
      body: JSON.stringify({
        memberIdOrEmail: "reply-removed-mate@example.test",
        organizationId: w.org,
      }),
    });
    assert.equal(removed.status, 200, await removed.clone().text());
    const after = await boxes.read();
    assert.equal(after.shared.autoReplyEnabled, false);
    assert.equal(after.shared.autoReplyBy, null);
    assert.equal(after.shared.autoReplyRevision, 2);
    assert.equal(after.shared.signature, "The team", "a shared address keeps its signature");
    assert.equal(after.own.signature, "", "their own address no longer signs as them");
    // The settings page reports it off to everyone.
    const listed = listMailboxSettings.response.parse(
      await (await t.request("/api/mailbox-settings", { cookie: w.owner.cookie })).json(),
    ).mailboxes;
    assert.equal(listed.find((box) => box.mailboxId === boxes.shared)!.autoReply.enabled, false);

    // A restore brings the membership and the setting back; replay removes both again.
    const db = createDb(t.env.DB);
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: w.org,
      userId: w.mateId,
      role: "member",
      createdAt: new Date(),
    });
    await db
      .update(mailbox)
      .set({ autoReplyEnabled: true, autoReplyBy: w.mateId })
      .where(eq(mailbox.id, boxes.shared));
    const [entry] = await journalEntries(t.env);
    for (const step of replayStatements(entry!, Date.now()))
      await t.env.DB.prepare(step.sql)
        .bind(...step.params)
        .run();
    assert.equal((await boxes.read()).shared.autoReplyEnabled, false);
  } finally {
    await t.dispose();
  }
});

test("leaving, account deletion and the nightly backstop also clear a departed person's reply and signature", async () => {
  const t = await createTestApp();
  try {
    // Leaving.
    const w = await team(t, "reply-leaver");
    await t.request("/api/mailboxes", { cookie: w.owner.cookie });
    const boxes = await mateSettings(t, w.org, w.mateId);
    const switched = await t.request("/api/auth/organization/set-active", {
      method: "POST",
      cookie: w.mate.cookie,
      body: JSON.stringify({ organizationId: w.org }),
    });
    const left = await t.request("/api/auth/organization/leave", {
      method: "POST",
      cookie: mergeCookies(w.mate.cookie, switched),
      body: JSON.stringify({ organizationId: w.org }),
    });
    assert.equal(left.status, 200, await left.clone().text());
    const after = await boxes.read();
    assert.equal(after.shared.autoReplyEnabled, false);
    assert.equal(after.shared.autoReplyBy, null);
    assert.equal(after.own.signature, "");
    assert.equal(after.shared.signature, "The team");

    // The read path alone already reports a reply off once its saver has no
    // membership, and the nightly job then clears the stored setting.
    const db = createDb(t.env.DB);
    await db
      .update(mailbox)
      .set({ autoReplyEnabled: true, autoReplyBy: w.mateId })
      .where(eq(mailbox.id, boxes.shared));
    await db.update(mailbox).set({ signature: "Mate" }).where(eq(mailbox.id, boxes.own));
    const listed = async () =>
      listMailboxSettings.response
        .parse(await (await t.request("/api/mailbox-settings", { cookie: w.owner.cookie })).json())
        .mailboxes.find((box) => box.mailboxId === boxes.shared)!.autoReply;
    assert.equal((await listed()).enabled, false);
    assert.equal((await listed()).active, false);
    await sweepAutoReplies(t.env);
    const swept = await boxes.read();
    assert.equal(swept.shared.autoReplyEnabled, false);
    assert.equal(swept.shared.autoReplyBy, null);
    assert.equal(swept.own.signature, "");
    assert.equal(swept.shared.signature, "The team");

    // Account deletion: the statements the guarded batch and replay share.
    const d = await team(t, "reply-deleted");
    await t.request("/api/mailboxes", { cookie: d.owner.cookie });
    const kept = await mateSettings(t, d.org, d.mateId);
    for (const step of accountErasureStatements(d.mateId, [], Date.now()))
      await t.env.DB.prepare(step.sql)
        .bind(...step.params)
        .run();
    const gone = await kept.read();
    assert.equal(gone.shared.autoReplyEnabled, false);
    assert.equal(gone.shared.autoReplyBy, null);
    assert.equal(gone.own.signature, "", "the person's own address no longer signs as them");
    assert.equal(gone.own.userId, null);
    assert.equal(gone.shared.signature, "The team");
  } finally {
    await t.dispose();
  }
});
