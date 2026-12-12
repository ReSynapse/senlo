import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { member, session } from "../../src/worker/db/schema/auth.ts";
import { workspaceAiSetting } from "../../src/worker/db/schema/workspace-ai.ts";
import { getWorkspaceAi } from "../../src/core/contracts/workspace-ai.ts";

test("every member reads the workspace AI switch; only current owners/admins of the reviewed workspace change it", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp(`ai-owner-${crypto.randomUUID()}@example.test`),
      teammate = await t.signUp(`ai-member-${crypto.randomUUID()}@example.test`);
    const db = createDb(t.env.DB);
    const read = async (cookie: string) => {
      const response = await t.request("/api/workspace-ai", { cookie });
      assert.equal(response.status, 200);
      return getWorkspaceAi.response.parse(await response.json());
    };
    const put = (cookie: string, body: unknown) =>
      t.request("/api/workspace-ai", { method: "PUT", cookie, body: JSON.stringify(body) });

    assert.equal((await t.request("/api/workspace-ai")).status, 401);
    const initial = await read(owner.cookie);
    assert.equal(initial.mailAi, true, "AI processing stays on by default");
    assert.equal(initial.canChange, true);
    const organizationId = initial.organizationId;

    assert.equal((await put(owner.cookie, { organizationId, mailAi: "no" })).status, 422);
    assert.equal(
      (await put(owner.cookie, { organizationId, mailAi: false, extra: 1 })).status,
      422,
    );
    // A review from another workspace cannot change the active one.
    const elsewhere = (await read(teammate.cookie)).organizationId;
    assert.equal(
      (await put(owner.cookie, { organizationId: elsewhere, mailAi: false })).status,
      409,
    );
    assert.equal((await read(owner.cookie)).mailAi, true);
    assert.equal((await read(teammate.cookie)).mailAi, true, "workspaces are independent");

    const off = await put(owner.cookie, { organizationId, mailAi: false });
    assert.equal(off.status, 200);
    assert.equal(getWorkspaceAi.response.parse(await off.json()).mailAi, false);
    assert.equal((await put(owner.cookie, { organizationId, mailAi: false })).status, 200);

    const [teammateUser] = await db
      .select({ userId: member.userId })
      .from(member)
      .where(eq(member.organizationId, elsewhere));
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId,
      userId: teammateUser!.userId,
      role: "member",
      createdAt: new Date(),
    });
    await db
      .update(session)
      .set({ activeOrganizationId: organizationId })
      .where(eq(session.userId, teammateUser!.userId));
    const seen = await read(teammate.cookie);
    assert.deepEqual(seen, { organizationId, mailAi: false, canChange: false });
    assert.equal((await put(teammate.cookie, { organizationId, mailAi: true })).status, 403);
    const [stored] = await db
      .select()
      .from(workspaceAiSetting)
      .where(eq(workspaceAiSetting.organizationId, organizationId));
    assert.equal(stored?.mailAi, false);
  } finally {
    await t.dispose();
  }
});
