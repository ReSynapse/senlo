import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { domain, domainClaim, member, user, session } from "../../src/worker/db/schema/index.ts";
import * as contracts from "../../src/core/contracts/domains.ts";
import type { MailSetupEvidence } from "../../src/worker/mail-setup.ts";
import type { AppBindings } from "../../src/worker/env.ts";

const name = "pilot.example.test",
  zoneId = "private-provider-zone",
  addresses = [`alex@${name}`];
async function fixture(env: Partial<AppBindings> = {}) {
  let inspectHook = async () => {},
    ownershipHook = async () => {};
  let evidence: MailSetupEvidence = { ownership: true, sender: true, mx: true, addresses };
  let reads = 0;
  const t = await createTestApp(env, {
    mailSetup: () => ({
      domains: [name],
      zoneId,
      async ownership() {
        reads++;
        await ownershipHook();
        return evidence.ownership;
      },
      async inspect() {
        reads++;
        await inspectHook();
        return evidence;
      },
    }),
  });
  const owner = await t.signUp("mail-setup-owner@example.test", "Owner");
  const foreign = await t.signUp("mail-setup-foreign@example.test", "Foreign");
  const db = createDb(t.env.DB);
  await db.update(user).set({ emailVerified: true });
  const org = (await (
    await t.request("/api/auth/organization/get-full-organization", { cookie: owner.cookie })
  ).json()) as { id: string };
  const id = crypto.randomUUID();
  await db.insert(domain).values({
    id,
    organizationId: org.id,
    name,
    token: "proof",
    state: "verified",
    createdAt: new Date().toISOString(),
  });
  await db.insert(domainClaim).values({ name, domainId: id });
  const path = `/api/domains/${id}/mail-setup`;
  return {
    ...t,
    db,
    owner,
    foreign,
    org,
    id,
    path,
    reads: () => reads,
    hook: (work: () => Promise<void>) => {
      inspectHook = work;
    },
    ownershipHook: (work: () => Promise<void>) => {
      ownershipHook = work;
    },
    evidence: (value: MailSetupEvidence) => {
      evidence = value;
    },
    inspect: (cookie = owner.cookie) => t.request(path, { cookie }),
    adopt: (reviewed = addresses, cookie = owner.cookie) =>
      t.request(path + "/adopt", {
        method: "POST",
        cookie,
        body: JSON.stringify({ addresses: reviewed }),
      }),
    state: async () => (await db.select().from(domain).where(eq(domain.id, id)))[0]!,
  };
}
test("external inspection is owned/admin-only, read-only and strips provider identities", async () => {
  const t = await fixture();
  try {
    assert.equal((await t.request(t.path)).status, 401);
    assert.equal((await t.inspect(t.foreign.cookie)).status, 404);
    const response = await t.inspect();
    assert.equal(response.status, 200);
    const result = contracts.inspectMailSetup.response.parse(await response.json());
    assert.equal(result.inspection.canAdopt, true);
    assert.equal((await t.state()).state, "verified");
    assert.ok(!JSON.stringify(result).includes(zoneId));
    await t.db.update(member).set({ role: "member" }).where(eq(member.organizationId, t.org.id));
    assert.equal((await t.inspect()).status, 403);
  } finally {
    await t.dispose();
  }
});
test("platform domain inspection and adoption refuse legacy claimed rows before provider reads", async () => {
  const t = await fixture({ PUBLIC_MAIL_DOMAIN: name });
  try {
    await t.db.update(domain).set({ state: "active" }).where(eq(domain.id, t.id));
    const before = await t.state();
    const claims = await t.db.select().from(domainClaim);
    for (const operation of ["inspect", "adopt"] as const) {
      const response = await t[operation]();
      assert.equal(response.status, 409);
      const body = (await response.json()) as { error: { message: string } };
      assert.equal(body.error.message, "This domain is managed by ReSynapse Mail.");
      assert.equal(t.reads(), 0);
      assert.deepEqual(await t.state(), before);
      assert.deepEqual(await t.db.select().from(domainClaim), claims);
    }
  } finally {
    await t.dispose();
  }
});
test("adoption rechecks the displayed addresses and preserves incomplete setup", async () => {
  const t = await fixture();
  try {
    assert.equal((await t.adopt(["other@pilot.example.test"])).status, 409);
    t.evidence({ ownership: true, sender: false, mx: true, addresses });
    assert.equal((await t.adopt()).status, 409);
    assert.equal((await t.state()).state, "verified");
    t.evidence({ ownership: true, sender: true, mx: true, addresses });
    const response = await t.adopt();
    assert.equal(response.status, 200);
    assert.equal(
      contracts.adoptMailSetup.response.parse(await response.json()).domain.state,
      "active",
    );
    assert.equal((await t.state()).zoneId, zoneId);
    assert.equal((await t.adopt()).status, 200);
  } finally {
    await t.dispose();
  }
});
for (const mutation of ["role", "claim", "logout"] as const)
  test(`adoption and private inspection cannot pass a late ${mutation} change`, async () => {
    for (const operation of ["inspect", "adopt"] as const) {
      const t = await fixture();
      try {
        t.hook(async () => {
          if (mutation === "role")
            await t.db
              .update(member)
              .set({ role: "member" })
              .where(eq(member.organizationId, t.org.id));
          if (mutation === "claim")
            await t.db.delete(domainClaim).where(eq(domainClaim.domainId, t.id));
          if (mutation === "logout") await t.db.delete(session);
        });
        assert.notEqual((await t[operation]()).status, 200);
        assert.notEqual((await t.state()).state, "active");
      } finally {
        await t.dispose();
      }
    }
  });
test("scoped TXT verification refuses late domain changes without claiming any name", async () => {
  const t = await fixture();
  try {
    await t.db.delete(domainClaim).where(eq(domainClaim.domainId, t.id));
    await t.db.update(domain).set({ state: "pending" }).where(eq(domain.id, t.id));
    t.ownershipHook(async () => {
      await t.db.update(domain).set({ token: "new-token" }).where(eq(domain.id, t.id));
    });
    const response = await t.request(`/api/domains/${t.id}/verify`, {
      method: "POST",
      cookie: t.owner.cookie,
      body: "{}",
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await t.db.select().from(domainClaim), []);
    assert.equal((await t.state()).state, "pending");
  } finally {
    await t.dispose();
  }
});
test("scoped TXT verification claims only its owned row in the atomic batch", async () => {
  const t = await fixture();
  try {
    await t.db.delete(domainClaim).where(eq(domainClaim.domainId, t.id));
    await t.db.update(domain).set({ state: "pending" }).where(eq(domain.id, t.id));
    await t.db.insert(domain).values({
      id: crypto.randomUUID(),
      organizationId: t.org.id,
      name: "unrelated.example.test",
      token: "unrelated",
      createdAt: new Date().toISOString(),
    });
    const response = await t.request(`/api/domains/${t.id}/verify`, {
      method: "POST",
      cookie: t.owner.cookie,
      body: "{}",
    });
    assert.equal(response.status, 200);
    const claims = await t.db.select().from(domainClaim);
    assert.equal(claims.length, 1);
    assert.equal(claims[0]!.domainId, t.id);
    assert.equal((await t.state()).state, "verified");
  } finally {
    await t.dispose();
  }
});
