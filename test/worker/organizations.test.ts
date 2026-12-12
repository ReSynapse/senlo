import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { apiErrorSchema } from "../../src/core/api/endpoint.ts";
import { createCategory, listCategories } from "../../src/core/contracts/mail.ts";
import { createTestApp, mergeCookies } from "../support/app.ts";

interface FullOrganization {
  id: string;
  name: string;
  members: { userId: string; role: string; user: { email: string } }[];
}

describe("organizations", () => {
  let t: Awaited<ReturnType<typeof createTestApp>>;
  before(async () => {
    t = await createTestApp();
  });
  after(() => t.dispose());

  async function activeOrganization(cookie: string) {
    const response = await t.request("/api/auth/organization/get-full-organization", { cookie });
    return (await response.json()) as FullOrganization;
  }

  test("an invited teammate shares the organization's categories until removed", async () => {
    const owner = await t.signUp("owner@team.test", "Owner");
    owner.cookie = await t.verifyEmail("owner@team.test", owner.cookie);
    const org = await activeOrganization(owner.cookie);
    const made = await t.request("/api/categories", {
      method: "POST",
      cookie: owner.cookie,
      body: JSON.stringify({ name: "Team plan" }),
    });
    assert.equal(made.status, 201);

    const invited = await t.request("/api/auth/organization/invite-member", {
      method: "POST",
      cookie: owner.cookie,
      body: JSON.stringify({ email: "mate@team.test", role: "member" }),
    });
    assert.equal(invited.status, 200);
    const email = t.lastEmail("mate@team.test");
    assert.equal(email?.template, "invitation");
    const invitationId = decodeURIComponent(email!.link!.split("/accept-invitation/")[1]!);

    const mate = await t.signUp("mate@team.test", "Mate");
    // Invitations can only be accepted from a verified address.
    const unverified = await t.request("/api/auth/organization/accept-invitation", {
      method: "POST",
      cookie: mate.cookie,
      body: JSON.stringify({ invitationId }),
    });
    assert.equal(unverified.status, 403);
    // Verification signs in with a fresh session; the old cookie cache still
    // says unverified for up to 5 minutes, exactly as in a browser.
    mate.cookie = await t.verifyEmail("mate@team.test", mate.cookie);
    const accepted = await t.request("/api/auth/organization/accept-invitation", {
      method: "POST",
      cookie: mate.cookie,
      body: JSON.stringify({ invitationId }),
    });
    assert.equal(accepted.status, 200, await accepted.clone().text());
    const switched = await t.request("/api/auth/organization/set-active", {
      method: "POST",
      cookie: mate.cookie,
      body: JSON.stringify({ organizationId: org.id }),
    });
    assert.equal(switched.status, 200);
    const mateCookie = mergeCookies(mate.cookie, switched);

    const shared = listCategories.response.parse(
      await (await t.request("/api/categories", { cookie: mateCookie })).json(),
    );
    assert.ok(shared.categories.some((category) => category.name === "Team plan"));

    // Members cannot manage billing.
    const checkout = await t.request("/api/billing/checkout", {
      method: "POST",
      cookie: mateCookie,
      body: JSON.stringify({ plan: "pro" }),
    });
    assert.equal(checkout.status, 403);

    const mateId = (await activeOrganization(owner.cookie)).members.find(
      (member) => member.user.email === "mate@team.test",
    )!.userId;
    const removed = await t.request("/api/auth/organization/remove-member", {
      method: "POST",
      cookie: owner.cookie,
      body: JSON.stringify({ memberIdOrEmail: "mate@team.test", organizationId: org.id }),
    });
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.ok(mateId);

    // The session still names the organization; membership is re-checked.
    const after = await t.request("/api/categories", { cookie: mateCookie });
    assert.equal(after.status, 403);
    assert.equal(apiErrorSchema.parse(await after.json()).error.code, "no_organization");
  });

  test("categories never cross organizations", async () => {
    const a = await t.signUp("a@orgs.test");
    const b = await t.signUp("b@orgs.test");
    const { category } = createCategory.response.parse(
      await (
        await t.request("/api/categories", {
          method: "POST",
          cookie: a.cookie,
          body: JSON.stringify({ name: "A only" }),
        })
      ).json(),
    );
    const listed = listCategories.response.parse(
      await (await t.request("/api/categories", { cookie: b.cookie })).json(),
    );
    assert.equal(
      listed.categories.some((item) => item.id === category.id),
      false,
    );
    assert.equal(
      (await t.request(`/api/categories/${category.id}`, { method: "DELETE", cookie: b.cookie }))
        .status,
      404,
    );
  });

  test("switching to an organization you are not in is refused", async () => {
    const outsider = await t.signUp("outsider@orgs.test");
    const owner = await t.signUp("victim@orgs.test");
    const org = await activeOrganization(owner.cookie);
    const response = await t.request("/api/auth/organization/set-active", {
      method: "POST",
      cookie: outsider.cookie,
      body: JSON.stringify({ organizationId: org.id }),
    });
    assert.equal(response.status, 403);
  });

  test("a user left with no membership still signs in and gets a new workspace", async () => {
    const { cookie } = await t.signUp("orphan@orgs.test");
    const before = await activeOrganization(cookie);
    await t.env.DB.prepare("DELETE FROM member WHERE organization_id = ?").bind(before.id).run();
    const signIn = await t.request("/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify({ email: "orphan@orgs.test", password: "correct-horse-battery" }),
    });
    assert.equal(signIn.status, 200, await signIn.clone().text());
    const after = await activeOrganization(mergeCookies("", signIn));
    assert.notEqual(after.id, before.id);
    assert.equal(after.members[0]?.role, "owner");
  });

  test("an organization with a paid plan cannot be deleted", async () => {
    const { cookie } = await t.signUp("paying@orgs.test");
    const org = await activeOrganization(cookie);
    await t.env.DB.prepare(
      "INSERT INTO billing_account (organization_id, plan, cancel_at_period_end, state_at, updated_at) VALUES (?, 'pro', 0, ?, ?)",
    )
      .bind(org.id, Date.now(), Date.now())
      .run();
    const response = await t.request("/api/auth/organization/delete", {
      method: "POST",
      cookie,
      body: JSON.stringify({ organizationId: org.id }),
    });
    assert.equal(response.status, 400);
    assert.equal((await activeOrganization(cookie)).id, org.id);
    const stored = await t.env.DB.prepare("SELECT id FROM organization WHERE id=?")
      .bind(org.id)
      .first();
    assert.ok(stored, "refused deletion must retain the paid workspace");
    const session = await t.env.DB.prepare(
      "SELECT active_organization_id FROM session WHERE user_id=(SELECT id FROM user WHERE email=?)",
    )
      .bind("paying@orgs.test")
      .first<{ active_organization_id: string }>();
    assert.equal(
      session?.active_organization_id,
      org.id,
      "refused deletion keeps live active selection",
    );
  });

  test("the Expo OAuth proxy is closed (it would redirect anywhere)", async () => {
    const response = await t.request(
      "/api/auth/expo-authorization-proxy?authorizationURL=https%3A%2F%2Fevil.example%2F",
      { redirect: "manual" },
    );
    assert.equal(response.status, 404);
  });
});
