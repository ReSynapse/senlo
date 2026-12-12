import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { enrollFixtureAccountProtection } from "../support/account-protection.ts";
import { authorizeAccountAction } from "../../src/core/contracts/account-security.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  calendarEvent,
  category,
  driveItem,
  forwardDestination,
  member,
  notionConnection,
} from "../../src/worker/db/schema/index.ts";
import {
  DATA_EXPORT_FORMAT,
  dataExportSchema,
  getDataExport,
} from "../../src/core/contracts/data-export.ts";
import { dataExportFileName } from "../../src/core/models/data-export.ts";
import { sensitiveSecurityRequest } from "../../src/worker/account-security-guard.ts";

type Fixture = Awaited<ReturnType<typeof createTestApp>>;

async function account(t: Fixture, email: string, name: string) {
  const { cookie } = await t.signUp(email, name);
  const me = (await (await t.request("/api/me", { cookie })).json()) as { user: { id: string } };
  const [row] = await createDb(t.env.DB)
    .select({ id: member.organizationId })
    .from(member)
    .where(eq(member.userId, me.user.id));
  return { cookie, userId: me.user.id, orgId: row!.id };
}

async function seed(t: Fixture, orgId: string, userId: string, label: string) {
  const db = createDb(t.env.DB),
    now = Date.now();
  await db.insert(category).values({
    id: `${label}-category`,
    organizationId: orgId,
    name: `${label} receipts`,
    description: `${label} category`,
  });
  await db.insert(calendarEvent).values({
    id: `${label}-event`,
    organizationId: orgId,
    title: `${label} planning`,
    start: "2026-11-02T09:00:00.000Z",
    end: "2026-11-02T10:00:00.000Z",
    timezone: "Europe/Brussels",
  });
  await db.insert(driveItem).values([
    {
      id: `${label}-shared`,
      organizationId: orgId,
      kind: "folder",
      name: `${label} shared folder`,
      state: "ready",
      requestId: `${label}-r1`,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: `${label}-personal`,
      organizationId: orgId,
      ownerUserId: userId,
      kind: "folder",
      name: `${label} personal folder`,
      state: "ready",
      requestId: `${label}-r2`,
      createdBy: userId,
      createdAt: now,
      updatedAt: now,
    },
  ]);
  await db.insert(forwardDestination).values({
    id: `${label}-destination`,
    organizationId: orgId,
    address: `${label}-copy@example.test`,
    tokenHash: `${label}-secret-token-hash`,
    expiresAt: now + 60_000,
    sentAt: now,
    createdAt: now,
  });
  await db.insert(notionConnection).values({
    id: `${label}-notion`,
    organizationId: orgId,
    state: "active",
    workspaceName: `${label} Notion`,
    accessCiphertext: `${label}-private-access`,
    refreshCiphertext: `${label}-private-refresh`,
    connectedBy: userId,
    createdAt: now,
    updatedAt: now,
  });
}

test("the data export path is a sensitive GET, like mail export", () => {
  assert.equal(sensitiveSecurityRequest("GET", getDataExport.path), true);
  assert.equal(sensitiveSecurityRequest("GET", `${getDataExport.path}s`), false);
  assert.equal(
    dataExportFileName({ exportedAt: "2026-10-31T12:00:00.000Z" }),
    "resynapse-mail-data-2026-10-31.json",
  );
});

test("data export needs a session", async () => {
  const t = await createTestApp();
  try {
    assert.equal((await t.request(getDataExport.path)).status, 401);
  } finally {
    await t.dispose();
  }
});

test("data export returns the account and active workspace without secrets or another workspace's data", async () => {
  const t = await createTestApp();
  try {
    const owner = await account(t, "export-owner@example.test", "Export owner");
    const other = await account(t, "export-other@example.test", "Other person");
    await seed(t, owner.orgId, owner.userId, "own");
    await seed(t, other.orgId, other.userId, "foreign");
    // The owner joins the other workspace as a member; its content is exported
    // only while that workspace is active, and the other member's personal
    // Drive folder never is.
    await createDb(t.env.DB).insert(member).values({
      id: crypto.randomUUID(),
      organizationId: other.orgId,
      userId: owner.userId,
      role: "member",
      createdAt: new Date(),
    });
    await t.env.DB.prepare(
      "INSERT INTO workspace_ai_setting(organization_id,mail_ai,updated_at) VALUES(?,0,1)",
    )
      .bind(other.orgId)
      .run();
    // Notification subscriptions (ADR 0223): the owner's and another person's.
    for (const [userId, label] of [
      [owner.userId, "own"],
      [other.userId, "foreign"],
    ])
      await t.env.DB.prepare(
        "INSERT INTO push_subscription(id,user_id,endpoint,p256dh,auth,created_at) VALUES(?,?,?,?,?,?)",
      )
        .bind(
          `${label}-push`,
          userId,
          `https://fcm.googleapis.com/push/${label}-capability`,
          `${label}-push-key`,
          `${label}-push-auth`,
          1_762_000_000_000,
        )
        .run();
    const response = await t.request(getDataExport.path, { cookie: owner.cookie });
    assert.equal(response.status, 200, await response.clone().text());
    const raw = await response.text();
    const data = dataExportSchema.parse(JSON.parse(raw));
    assert.equal(data.format, DATA_EXPORT_FORMAT);
    // The push service's host and dates only: the address and keys stay server-side.
    assert.deepEqual(data.notificationDevices, [
      {
        service: "fcm.googleapis.com",
        createdAt: new Date(1_762_000_000_000).toISOString(),
        lastDeliveredAt: null,
      },
    ]);
    for (const secret of ["own-capability", "own-push-key", "own-push-auth"])
      assert.equal(raw.includes(secret), false, secret);
    assert.equal(data.account.email, "export-owner@example.test");
    assert.deepEqual(data.account.signInMethods, ["credential"]);
    assert.equal(data.sessions.filter((s) => s.current).length, 1);
    assert.deepEqual(
      data.workspaces.map((w) => [w.id, w.active]).sort(),
      [
        [owner.orgId, true],
        [other.orgId, false],
      ].sort(),
    );
    const workspace = data.workspace!;
    assert.equal(workspace.id, owner.orgId);
    assert.deepEqual(
      workspace.calendarEvents.map((e) => e.title),
      ["own planning"],
    );
    assert.ok(workspace.categories.some((c) => c.name === "own receipts"));
    assert.deepEqual(workspace.driveItems.map((i) => [i.name, i.space]).sort(), [
      ["own personal folder", "personal"],
      ["own shared folder", "shared"],
    ]);
    assert.deepEqual(workspace.forwardingDestinations, [
      {
        address: "own-copy@example.test",
        state: "pending",
        verifiedAt: null,
        createdAt: workspace.forwardingDestinations![0]!.createdAt,
      },
    ]);
    assert.equal(workspace.connections.notion?.workspaceName, "own Notion");
    assert.equal(workspace.mailAi, true);
    assert.deepEqual(data.truncated, []);

    // No credential material, and nothing from the inactive workspace.
    for (const secret of [
      "secret-token-hash",
      "private-access",
      "private-refresh",
      "foreign",
      "export-other@example.test",
    ])
      assert.equal(raw.includes(secret), false, secret);
    const [session] = (await t.env.DB.prepare("SELECT token FROM session WHERE user_id=?")
      .bind(owner.userId)
      .raw()) as [string][];
    assert.equal(raw.includes(session![0]), false);
    const hashes = (await t.env.DB.prepare("SELECT password FROM account WHERE user_id=?")
      .bind(owner.userId)
      .raw()) as [string | null][];
    for (const [hash] of hashes) if (hash) assert.equal(raw.includes(hash), false);

    // Switching to the shared workspace exports its content, but not the other
    // member's personal Drive items.
    const switched = await t.request("/api/auth/organization/set-active", {
      method: "POST",
      cookie: owner.cookie,
      body: JSON.stringify({ organizationId: other.orgId }),
    });
    assert.equal(switched.status, 200, await switched.clone().text());
    const shared = dataExportSchema.parse(
      await (await t.request(getDataExport.path, { cookie: owner.cookie })).json(),
    );
    assert.equal(shared.workspace?.id, other.orgId);
    assert.deepEqual(
      shared.workspace?.driveItems.map((i) => i.name),
      ["foreign shared folder"],
    );
    assert.deepEqual(
      shared.workspace?.calendarEvents.map((e) => e.title),
      ["foreign planning"],
    );
    // An ordinary member does not see the owner-only forwarding settings.
    assert.equal(shared.workspace?.forwardingDestinations, null);
    assert.equal(shared.workspace?.forwardingRules, null);
    assert.equal(shared.workspace?.mailAi, false);
    assert.equal(shared.account.email, "export-owner@example.test");
  } finally {
    await t.dispose();
  }
});

test("a protected account approves each data export with an exact action proof", async () => {
  const t = await createTestApp();
  try {
    const { cookie: first } = await t.signUp("export-protected@example.test", "Protected");
    let cookie = await t.verifyEmail("export-protected@example.test", first);
    cookie = await enrollFixtureAccountProtection(t, cookie, "correct-horse-battery");
    const unproven = await t.request(getDataExport.path, { cookie });
    assert.equal(unproven.status, 403);
    assert.equal(
      ((await unproven.json()) as { error: { code: string } }).error.code,
      "action_proof_required",
    );
    const approved = await t.request(authorizeAccountAction.path, {
      cookie,
      method: "POST",
      body: JSON.stringify({
        method: "GET",
        path: getDataExport.path,
        bodySha256: createHash("sha256").update("").digest("hex"),
      }),
    });
    assert.equal(approved.status, 200, await approved.clone().text());
    const { proofId } = authorizeAccountAction.response.parse(await approved.json());
    const proven = await t.request(getDataExport.path, {
      cookie,
      headers: { "X-Senlo-Action-Proof": proofId },
    });
    assert.equal(proven.status, 200, await proven.clone().text());
    const data = dataExportSchema.parse(await proven.json());
    assert.equal(data.account.twoFactorEnabled, true);
    // The proof is single-use.
    const replay = await t.request(getDataExport.path, {
      cookie,
      headers: { "X-Senlo-Action-Proof": proofId },
    });
    assert.equal(replay.status, 403);
  } finally {
    await t.dispose();
  }
});
