import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp, mergeCookies } from "../support/app.ts";
import {
  enrollFixtureAccountProtection,
  requestWithFixtureActionProof,
} from "../support/account-protection.ts";
import { initializeAccountSecurityEnvironment } from "../../src/worker/account-security.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  mail,
  mailbox,
  member,
  notionConnection,
  organization,
  session,
  user,
} from "../../src/worker/db/schema/index.ts";
import * as contracts from "../../src/core/contracts/account-deletion.ts";
import { verifyAccountPrimary } from "../../src/core/contracts/account-security.ts";
import { journalEntries } from "../support/erasure-journal.ts";
import { retiredAt } from "../support/object-purge.ts";
import { guardPolarClient, type PolarClient } from "../../src/worker/billing/polar.ts";

const password = "correct-horse-battery";
type Fixture = Awaited<ReturnType<typeof createTestApp>>;

async function me(t: Fixture, cookie: string) {
  const response = await t.request("/api/me", { cookie });
  return response.status === 200
    ? ((await response.json()) as { user: { id: string } }).user.id
    : null;
}
async function personalOrg(t: Fixture, userId: string) {
  const [row] = await createDb(t.env.DB)
    .select({ id: member.organizationId })
    .from(member)
    .where(eq(member.userId, userId));
  return row!.id;
}
async function primary(t: Fixture, cookie: string) {
  const response = await t.request(verifyAccountPrimary.path, {
    cookie,
    method: "POST",
    body: JSON.stringify({ password }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return mergeCookies(cookie, response);
}

test("account deletion needs typed confirmation, fresh primary and an exact MFA proof; it deletes sole workspaces and leaves shared ones", async () => {
  // Billing is configured so the deleted workspace's Polar customer is forgotten.
  const polarCalls: unknown[][] = [];
  const t = await createTestApp(
    {
      POLAR_SERVER: "sandbox",
      POLAR_PRODUCTS: { pro: "prod_pro_test" },
      POLAR_ACCESS_TOKEN: "polar_oat_fake",
      POLAR_WEBHOOK_SECRET: "whsec_ZmFrZQ==",
    },
    {
      // Guarded like the real client: its session check must not refuse a
      // call made after the session was deleted with the account.
      polar: (env) =>
        guardPolarClient(env, {
          async deleteCustomer(...args: unknown[]) {
            polarCalls.push(args);
          },
        } as unknown as PolarClient),
    },
  );
  try {
    const db = createDb(t.env.DB);
    await initializeAccountSecurityEnvironment(t.env.DB, t.env.AUTH_SECURITY_GENERATION!);
    const owner = await t.signUp("delete-me@example.test", "Leaving");
    const host = await t.signUp("host@example.test", "Host");
    const ownerId = (await me(t, owner.cookie))!,
      hostId = (await me(t, host.cookie))!;
    await t.request("/api/mailboxes", { cookie: owner.cookie });
    const personal = await personalOrg(t, ownerId),
      shared = await personalOrg(t, hostId);
    // The leaving user is an ordinary member of another person's workspace and
    // connected Notion there with their own credentials.
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: shared,
      userId: ownerId,
      role: "member",
      createdAt: new Date(),
    });
    const notionId = crypto.randomUUID();
    await db.insert(notionConnection).values({
      id: notionId,
      organizationId: shared,
      state: "active",
      accessCiphertext: "private-access",
      refreshCiphertext: "private-refresh",
      connectedBy: ownerId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    await t.request("/api/mailboxes", { cookie: host.cookie });
    const [hostBox] = await db.select().from(mailbox).where(eq(mailbox.organizationId, shared));
    assert.ok(hostBox);
    const sharedBox = hostBox.id;
    // Invitations addressed to the leaving account go with it; others stay.
    for (const [email, status] of [
      ["delete-me@example.test", "pending"],
      ["Delete-Me@example.test", "canceled"],
      ["someone-else@example.test", "pending"],
    ])
      await t.env.DB.prepare(
        "INSERT INTO invitation(id,organization_id,email,role,status,expires_at,created_at,inviter_id) VALUES(?,?,?,'member',?,?,?,?)",
      )
        .bind(
          crypto.randomUUID(),
          shared,
          email,
          status,
          Date.now() + 86_400_000,
          Date.now(),
          hostId,
        )
        .run();
    await db.update(mailbox).set({ userId: ownerId }).where(eq(mailbox.id, sharedBox));
    // Drive files: one in the sole workspace, the leaver's own file in the shared
    // workspace, and a shared-space file there that stays.
    const driveFile = async (org: string, ownerUserId: string | null) => {
      const item = crypto.randomUUID(),
        version = crypto.randomUUID();
      await t.env.DB.batch([
        t.env.DB.prepare(
          "INSERT INTO drive_item(id,organization_id,owner_user_id,kind,name,state,current_version_id,request_id,created_at,updated_at) VALUES(?,?,?,'file','f.txt','ready',?,?,0,0)",
        ).bind(item, org, ownerUserId, version, crypto.randomUUID()),
        t.env.DB.prepare(
          "INSERT INTO drive_version(id,organization_id,item_id,object_key,size,sha256,state,created_at) VALUES(?,?,?,?,1,'',?,0)",
        ).bind(version, org, item, `drive/${version}`, "ready"),
      ]);
      return `drive/${version}`;
    };
    const soleDrive = await driveFile(personal, null),
      leaverDrive = await driveFile(shared, ownerId),
      teamDrive = await driveFile(shared, null);
    let cookie = await t.verifyEmail("delete-me@example.test", owner.cookie);
    cookie = await enrollFixtureAccountProtection(t, cookie, password);

    const preview = contracts.getAccountDeletion.response.parse(
      await (await t.request(contracts.getAccountDeletion.path, { cookie })).json(),
    );
    assert.equal(preview.passwordAvailable, true);
    assert.deepEqual(
      Object.fromEntries(preview.workspaces.map((item) => [item.id, item.outcome])),
      { [personal]: "delete", [shared]: "leave" },
    );
    assert.equal((await t.request(contracts.getAccountDeletion.path)).status, 401);

    const body = JSON.stringify({ confirmation: "DELETE-ME@example.test" });
    // Without an exact proof nothing is written.
    const unproven = await t.request(contracts.deleteAccount.path, {
      cookie,
      method: "POST",
      body,
    });
    assert.equal(unproven.status, 403);
    assert.equal(
      ((await unproven.json()) as { error: { code: string } }).error.code,
      "action_proof_required",
    );
    const wrong = await requestWithFixtureActionProof(t, contracts.deleteAccount.path, {
      cookie,
      method: "POST",
      body: JSON.stringify({ confirmation: "someone@example.test" }),
    });
    assert.equal(wrong.status, 422);
    // A stale primary ceremony refuses even with a valid MFA proof.
    await t.env.DB.prepare("UPDATE account_session_protection SET primary_at=? WHERE user_id=?")
      .bind(Date.now() - 11 * 60_000, ownerId)
      .run();
    const stale = await requestWithFixtureActionProof(t, contracts.deleteAccount.path, {
      cookie,
      method: "POST",
      body,
    });
    assert.equal(stale.status, 403);
    assert.equal(
      ((await stale.json()) as { error: { code: string } }).error.code,
      "primary_required",
    );
    assert.ok(await me(t, cookie));

    cookie = await primary(t, cookie);
    const deleted = await requestWithFixtureActionProof(t, contracts.deleteAccount.path, {
      cookie,
      method: "POST",
      body,
    });
    assert.equal(deleted.status, 200, await deleted.clone().text());
    assert.deepEqual(contracts.deleteAccount.response.parse(await deleted.json()), {
      deleted: true,
    });
    assert.equal(await me(t, cookie), null);
    assert.equal((await db.select().from(user).where(eq(user.id, ownerId))).length, 0);
    const journalled = await journalEntries(t.env);
    // Enrolling the authenticator was journalled too; deletion names the account
    // and the sole workspace it removed (ADR 0157).
    assert.deepEqual(
      journalled.map((entry) => [entry.kind, entry.userId, entry.subjects]),
      [
        ["factor_changed", ownerId, []],
        ["account_deleted", ownerId, [personal]],
      ],
    );
    assert.equal((await db.select().from(session).where(eq(session.userId, ownerId))).length, 0);
    assert.equal(
      (await db.select().from(organization).where(eq(organization.id, personal))).length,
      0,
    );
    assert.equal((await db.select().from(mail).where(eq(mail.organizationId, personal))).length, 0);
    for (const table of [
      "account",
      "account_security",
      "account_factor",
      "account_action_proof",
      "oauth_consent",
      "agent_draft_operation",
    ])
      assert.equal(
        (await t.env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE user_id=?`)
          .bind(ownerId)
          .first<{ n: number }>())!.n,
        0,
        table,
      );
    // The shared workspace remains; its address stays workspace-owned.
    assert.equal(
      (await db.select().from(organization).where(eq(organization.id, shared))).length,
      1,
    );
    assert.deepEqual(
      (await db.select().from(member).where(eq(member.organizationId, shared))).map(
        (row) => row.userId,
      ),
      [hostId],
    );
    const [box] = await db.select().from(mailbox).where(eq(mailbox.id, sharedBox));
    assert.equal(box!.userId, null);
    const [notion] = await db
      .select()
      .from(notionConnection)
      .where(eq(notionConnection.id, notionId));
    assert.equal(notion!.state, "revoked");
    assert.equal(notion!.accessCiphertext, null);
    assert.equal(notion!.refreshCiphertext, null);
    assert.equal(notion!.connectedBy, null);
    assert.ok(await me(t, host.cookie));
    // The removed Drive files enter the delayed purge (ADR 0157); the team's stays.
    assert.ok(await retiredAt(t.env, soleDrive));
    assert.ok(await retiredAt(t.env, leaverDrive));
    assert.equal(await retiredAt(t.env, teamDrive), null);
    const invitations = await t.env.DB.prepare("SELECT email FROM invitation").all<{
      email: string;
    }>();
    assert.deepEqual(
      invitations.results.map((row) => row.email),
      ["someone-else@example.test"],
    );
    assert.deepEqual(polarCalls, [[personal, { anonymize: true }]]);
  } finally {
    await t.dispose();
  }
});
