import assert from "node:assert/strict";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import { createTestApp, mergeCookies } from "../support/app.ts";
import { TURNSTILE_TOKEN } from "../support/turnstile.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { domain, domainClaim, member } from "../../src/worker/db/schema/index.ts";
import { createAddressGrant, listAddressGrants } from "../../src/core/contracts/address-grants.ts";

const CODE = "Fixture-Friends-Code";
const DOMAIN = "acme.example.test";
const publicConfig = {
  PUBLIC_SIGNUP_ENABLED: "true",
  PUBLIC_MAIL_DOMAIN: "senlo.test",
  MAIL_DOMAIN: "example.org",
  WORKSPACE_OWNER_EMAIL: "owner@example.org",
  TERMS_VERSION: "2026-10-29",
  SIGNUP_INVITE_CODE: CODE,
};
type App = Awaited<ReturnType<typeof createTestApp>>;

function signUp(t: App, email: string, extra: Record<string, unknown> = {}) {
  return t.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: TURNSTILE_TOKEN,
    body: JSON.stringify({
      name: "Alice Martin",
      email,
      password: "correct-horse-battery",
      termsVersion: "2026-10-29",
      ...extra,
    }),
  });
}

/** A verified account in a fresh workspace. */
async function account(t: App, email: string, extra: Record<string, unknown> = {}) {
  const created = await signUp(t, email, { inviteCode: CODE, ...extra });
  assert.equal(created.status, 200, await created.clone().text());
  return t.verifyEmail(email, mergeCookies("", created));
}

async function json<T>(response: Response, schema: { parse(value: unknown): T }) {
  assert.ok(response.ok, `${response.status} ${await response.clone().text()}`);
  return schema.parse(await response.json());
}

/** A company workspace that owns an active, claimed custom domain. */
async function company(t: App) {
  const cookie = await account(t, "boss@example.test", { localPart: "boss" });
  const grants = await json(
    await t.request(listAddressGrants.path, { cookie }),
    listAddressGrants.response,
  );
  const db = createDb(t.env.DB),
    domainId = crypto.randomUUID();
  await db.insert(domain).values({
    id: domainId,
    organizationId: grants.organizationId,
    name: DOMAIN,
    token: "proof",
    state: "active",
    createdAt: new Date().toISOString(),
  });
  await db.insert(domainClaim).values({ name: DOMAIN, domainId });
  const give = (body: Record<string, unknown>, as = cookie) =>
    t.request(createAddressGrant.path, {
      method: "POST",
      cookie: as,
      body: JSON.stringify({ organizationId: grants.organizationId, domainId, ...body }),
    });
  return { cookie, db, domainId, organizationId: grants.organizationId, give };
}

test("only admins of a workspace with an active custom domain give addresses, each held once", async () => {
  const t = await createTestApp(publicConfig);
  try {
    const acme = await company(t);
    const listed = await json(
      await t.request(listAddressGrants.path, { cookie: acme.cookie }),
      listAddressGrants.response,
    );
    assert.deepEqual(listed.domains, [{ id: acme.domainId, name: DOMAIN }]);
    assert.equal(listed.canManage, true);

    const alice = { localPart: "Alice", name: "Alice Martin", email: " Alice@Example.test " };
    assert.equal((await t.request(createAddressGrant.path, { method: "POST" })).status, 401);
    // A stranger's workspace cannot use another workspace's domain.
    const stranger = await account(t, "stranger@example.test", { localPart: "stranger" });
    const strangerOrg = (
      await json(
        await t.request(listAddressGrants.path, { cookie: stranger }),
        listAddressGrants.response,
      )
    ).organizationId;
    const foreign = await t.request(createAddressGrant.path, {
      method: "POST",
      cookie: stranger,
      body: JSON.stringify({ ...alice, organizationId: strangerOrg, domainId: acme.domainId }),
    });
    assert.equal(foreign.status, 422);
    // The reviewed workspace must be the active one.
    assert.equal((await acme.give({ ...alice, organizationId: strangerOrg })).status, 409);
    // A pending domain gives nothing.
    await acme.db.update(domain).set({ state: "pending" }).where(eq(domain.id, acme.domainId));
    assert.equal((await acme.give(alice)).status, 422);
    await acme.db.update(domain).set({ state: "active" }).where(eq(domain.id, acme.domainId));

    const created = await json(await acme.give(alice), createAddressGrant.response);
    assert.equal(created.grant.address, `alice@${DOMAIN}`);
    assert.equal(created.grant.email, "alice@example.test");
    assert.equal(created.grant.state, "pending");
    const sent = t.lastEmail("alice@example.test");
    assert.equal(sent?.template, "address-grant");
    assert.match(sent!.link!, new RegExp(`/accept-address/${created.grant.id}$`));

    assert.equal((await acme.give({ ...alice, email: "other@example.test" })).status, 409);
    const mailboxCreate = await t.request("/api/mailboxes", {
      method: "POST",
      cookie: acme.cookie,
      body: JSON.stringify({ domainId: acme.domainId, localPart: "alice", name: "Alice" }),
    });
    assert.equal(mailboxCreate.status, 409, "a pending grant holds its address");

    // Members of the workspace see no grants and cannot give addresses.
    const [strangerUser] = await acme.db
      .select({ userId: member.userId })
      .from(member)
      .where(eq(member.organizationId, strangerOrg));
    await acme.db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: acme.organizationId,
      userId: strangerUser!.userId,
      role: "member",
      createdAt: new Date(),
    });
    const switched = await t.request("/api/auth/organization/set-active", {
      method: "POST",
      cookie: stranger,
      body: JSON.stringify({ organizationId: acme.organizationId }),
    });
    const memberCookie = mergeCookies(stranger, switched);
    const seen = await json(
      await t.request(listAddressGrants.path, { cookie: memberCookie }),
      listAddressGrants.response,
    );
    assert.deepEqual([seen.canManage, seen.grants, seen.domains], [false, [], []]);
    assert.equal(
      (await acme.give({ ...alice, localPart: "bob", email: "bob@example.test" }, memberCookie))
        .status,
      403,
    );
  } finally {
    await t.dispose();
  }
});
