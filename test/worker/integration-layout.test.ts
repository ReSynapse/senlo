import { getMe } from "../../src/core/contracts/session.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { member } from "../../src/worker/db/schema/auth.ts";
import { integrationLayout } from "../../src/worker/db/schema/integration-layout.ts";
import {
  defaultIntegrationPreferences,
  getIntegrationLayout,
  type SaveIntegrationLayout,
} from "../../src/core/contracts/integration-layout.ts";
async function fixture() {
  const t = await createTestApp(),
    signed = await t.signUp(`layout-${crypto.randomUUID()}@example.test`),
    cookie = signed.cookie;
  const me = getMe.response.parse(await (await t.request("/api/me", { cookie })).json()).user;
  const db = createDb(t.env.DB),
    [m] = await db.select().from(member).where(eq(member.userId, me.id));
  assert.ok(m);
  const scope = { userId: me.id as string, organizationId: m.organizationId };
  const path = (target = scope) => `${getIntegrationLayout.path}?${new URLSearchParams(target)}`;
  const put = (body: SaveIntegrationLayout, target = scope, sessionCookie = cookie) =>
    t.request(path(target), { method: "PUT", body: JSON.stringify(body), cookie: sessionCookie });
  return { ...t, db, cookie, scope, path, put };
}
test("layout endpoints require current membership, strict inputs and an exact actor/workspace target", async () => {
  const t = await fixture();
  try {
    assert.equal((await t.request(t.path())).status, 401);
    assert.equal((await t.request(getIntegrationLayout.path, { cookie: t.cookie })).status, 422);
    for (const scope of [
      { ...t.scope, userId: "foreign" },
      { ...t.scope, organizationId: "foreign" },
    ]) {
      assert.equal((await t.request(t.path(scope), { cookie: t.cookie })).status, 404);
      assert.equal(
        (await t.put({ revision: null, preferences: defaultIntegrationPreferences() }, scope))
          .status,
        404,
      );
    }
    for (const body of [
      { revision: 0, preferences: defaultIntegrationPreferences() },
      { revision: null, preferences: { ...defaultIntegrationPreferences(), unknown: true } },
      { revision: null, preferences: defaultIntegrationPreferences(), userId: "foreign" },
    ])
      assert.equal(
        (await t.request(t.path(), { method: "PUT", body: JSON.stringify(body), cookie: t.cookie }))
          .status,
        422,
      );
    const initial = await t.request(t.path(), { cookie: t.cookie });
    assert.equal(initial.status, 200);
    assert.deepEqual(getIntegrationLayout.response.parse(await initial.json()), { layout: null });
    await t.db.delete(member).where(eq(member.userId, t.scope.userId));
    assert.equal((await t.request(t.path(), { cookie: t.cookie })).status, 403);
    assert.equal(
      (await t.put({ revision: null, preferences: defaultIntegrationPreferences() })).status,
      403,
    );
    assert.equal((await t.db.select().from(integrationLayout)).length, 0);
  } finally {
    await t.dispose();
  }
});
