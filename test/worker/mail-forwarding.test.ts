import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  category,
  domain,
  domainClaim,
  mailbox,
  member,
  mail,
  forwardDestination,
  forwardRule,
  forwardDelivery,
} from "../../src/worker/db/schema/index.ts";
import {
  matchingForwardDestinations,
  currentForwardDeliveryAuthority,
  createForwardDestination,
  WORKSPACE_CONFIRMATIONS_PER_DAY,
} from "../../src/worker/mail-forwarding.ts";
import * as c from "../../src/core/contracts/mail-forwarding.ts";

async function setup() {
  const t = await createTestApp(),
    signedUp = await t.signUp("forward-owner@example.test", "ForwardOwner"),
    owner = { cookie: await t.verifyEmail("forward-owner@example.test", signedUp.cookie) },
    other = await t.signUp("forward-other@example.test", "Other");
  const db = createDb(t.env.DB);
  const [box] = await db.select().from(mailbox).where(eq(mailbox.address, "forwardowner@senlo.me"));
  const [foreignBox] = await db.select().from(mailbox).where(eq(mailbox.address, "other@senlo.me"));
  assert.ok(box);
  assert.ok(foreignBox);
  const call = (path: string, method = "GET", body?: unknown, cookie = owner.cookie) =>
    t.request(path, {
      cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  async function ok(response: Response, status = 200) {
    assert.equal(response.status, status, await response.clone().text());
    return response;
  }
  async function destination(address = "external@example.test") {
    const input = { id: crypto.randomUUID(), address };
    const response = await ok(await call("/api/mail-forwarding/destinations", "POST", input));
    return {
      input,
      destination: c.createForwardDestination.response.parse(await response.json()).destination,
    };
  }
  function token(address: string) {
    const link = t.lastEmail(address)?.link;
    assert.ok(link);
    const token = new URL(link).searchParams.get("token");
    assert.ok(token);
    return token;
  }
  async function verified(address = "verified@example.test") {
    const created = await destination(address);
    await ok(await call("/api/mail-forwarding/confirm", "POST", { token: token(address) }, ""));
    return c.getForwardDestination.response.parse(
      await (await ok(await call(`/api/mail-forwarding/destinations/${created.input.id}`))).json(),
    ).destination;
  }
  async function rule(destinationId: string, overrides: Partial<c.ForwardRule> = {}) {
    const input = c.forwardRuleInput.parse({
      id: crypto.randomUUID(),
      mailboxId: box!.id,
      destinationId,
      name: "Future mail",
      enabled: true,
      conditions: {},
      ...overrides,
    });
    const response = await ok(await call("/api/mail-forwarding/rules", "POST", input));
    return { input, rule: c.createForwardRule.response.parse(await response.json()).rule };
  }
  return {
    ...t,
    owner,
    other,
    db,
    box: box!,
    foreignBox: foreignBox!,
    call,
    ok,
    destination,
    token,
    verified,
    rule,
  };
}
test("external destination consent is explicit, expiring and single-use; stable creates never send a second challenge", async () => {
  const t = await setup();
  try {
    t.env.APP_URL = "";
    const { input, destination } = await t.destination("External@Example.test");
    assert.equal(destination.address, "external@example.test");
    assert.equal(destination.state, "pending");
    const secret = t.token(destination.address),
      [stored] = await t.db
        .select()
        .from(forwardDestination)
        .where(eq(forwardDestination.id, input.id));
    assert.ok(stored?.tokenHash);
    assert.equal(new URL(t.lastEmail(destination.address)!.link!).origin, "https://app.test");
    assert.notEqual(stored.tokenHash, secret);
    assert.ok(stored.expiresAt > Date.now());
    assert.equal("tokenHash" in destination, false);
    assert.equal("organizationId" in destination, false);
    const challengeCount = () =>
      t.outbox.filter((item) => item.template === "forward-destination-verification").length;
    await t.ok(await t.call("/api/mail-forwarding/destinations", "POST", input));
    assert.equal(challengeCount(), 1);
    await t.request(`/forwarding/confirm?token=${secret}`);
    assert.equal(
      (await t.db.select().from(forwardDestination).where(eq(forwardDestination.id, input.id)))[0]!
        .state,
      "pending",
    );
    assert.equal(
      (
        await t.call("/api/mail-forwarding/rules", "POST", {
          id: crypto.randomUUID(),
          mailboxId: t.box.id,
          destinationId: input.id,
          name: "Blocked pending destination",
          enabled: true,
          conditions: {},
        })
      ).status,
      409,
    );
    await t.ok(await t.call("/api/mail-forwarding/confirm", "POST", { token: secret }, ""));
    assert.equal(
      (await t.call("/api/mail-forwarding/confirm", "POST", { token: secret }, "")).status,
      400,
    );
    const confirmed = c.getForwardDestination.response.parse(
      await (await t.ok(await t.call(`/api/mail-forwarding/destinations/${input.id}`))).json(),
    ).destination;
    assert.equal(confirmed.state, "verified");
    assert.equal(confirmed.revision, 1);
    assert.ok(confirmed.verifiedAt);
    await t.rule(input.id);
    assert.equal((await t.db.select().from(forwardDelivery)).length, 0);
    const expired = await t.destination("expired@example.test"),
      expiredToken = t.token(expired.destination.address);
    await t.db
      .update(forwardDestination)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(forwardDestination.id, expired.input.id));
    assert.equal(
      (await t.call("/api/mail-forwarding/confirm", "POST", { token: expiredToken }, "")).status,
      400,
    );
  } finally {
    await t.dispose();
  }
});
test("resend rotates confirmation tokens with cooldown/revisions, disable invalidates them, and failed email is visible", async () => {
  const t = await setup();
  try {
    const { input } = await t.destination(),
      old = t.token(input.address);
    assert.equal(
      (
        await t.call(`/api/mail-forwarding/destinations/${input.id}/resend`, "POST", {
          revision: 0,
        })
      ).status,
      429,
    );
    await t.db
      .update(forwardDestination)
      .set({ sentAt: Date.now() - 61_000 })
      .where(eq(forwardDestination.id, input.id));
    t.env.APP_URL = "";
    await t.ok(
      await t.call(`/api/mail-forwarding/destinations/${input.id}/resend`, "POST", { revision: 0 }),
    );
    const replacement = t.token(input.address);
    t.env.APP_URL = "https://app.test";
    assert.notEqual(replacement, old);
    assert.equal(
      (await t.call("/api/mail-forwarding/confirm", "POST", { token: old }, "")).status,
      400,
    );
    assert.equal(
      (
        await t.call(`/api/mail-forwarding/destinations/${input.id}/disable`, "POST", {
          revision: 0,
        })
      ).status,
      409,
    );
    await t.ok(
      await t.call(`/api/mail-forwarding/destinations/${input.id}/disable`, "POST", {
        revision: 1,
      }),
    );
    assert.equal(
      (await t.call("/api/mail-forwarding/confirm", "POST", { token: replacement }, "")).status,
      400,
    );
    const failed = await createForwardDestination(
      t.env,
      t.box.organizationId,
      c.forwardDestinationInput.parse({ id: crypto.randomUUID(), address: "failed@example.test" }),
      {
        provider: "failure-test",
        send: async () => {
          throw new Error("provider private failure");
        },
      },
    );
    assert.equal(failed.state, "pending");
    assert.equal(failed.verificationError, "delivery_failed");
    assert.equal(JSON.stringify(t.logs).includes("provider private failure"), false);
  } finally {
    await t.dispose();
  }
});
test("confirmation emails need a verified sender and are capped per address and per workspace each day", async () => {
  const t = await setup();
  try {
    const challenges = () =>
      t.outbox.filter((item) => item.template === "forward-destination-verification").length;
    // The other workspace's admin has not verified their account email.
    const unverified = await t.call(
      "/api/mail-forwarding/destinations",
      "POST",
      { id: crypto.randomUUID(), address: "unverified-sender@example.test" },
      t.other.cookie,
    );
    assert.equal(unverified.status, 403);
    assert.match(
      JSON.parse(await unverified.text()).error.message,
      /Verify your account email before sending forwarding confirmations/,
    );
    assert.equal(challenges(), 0);
    const { input } = await t.destination("capped@example.test");
    const resend = async (revision: number, cookie = t.owner.cookie) => {
      await t.db
        .update(forwardDestination)
        .set({ sentAt: Date.now() - 61_000 })
        .where(eq(forwardDestination.id, input.id));
      return t.call(
        `/api/mail-forwarding/destinations/${input.id}/resend`,
        "POST",
        { revision },
        cookie,
      );
    };
    assert.equal((await resend(0, t.other.cookie)).status, 403);
    await t.ok(await resend(0));
    // Disabling stops the address; only an explicit re-enable sends again, and
    // it counts against the same daily budget.
    await t.ok(
      await t.call(`/api/mail-forwarding/destinations/${input.id}/disable`, "POST", {
        revision: 1,
      }),
    );
    await t.ok(await resend(2));
    assert.equal(challenges(), 3);
    const limited = await resend(3);
    assert.equal(limited.status, 429);
    assert.match(
      JSON.parse(await limited.text()).error.message,
      /already received 3 confirmation emails in the last 24 hours/,
    );
    assert.equal(challenges(), 3);
    // Workspace budget: sends across every destination in the last day.
    for (let index = 0; challenges() < WORKSPACE_CONFIRMATIONS_PER_DAY; index++)
      await t.destination(`budget-${index}@example.test`);
    const over = await t.call("/api/mail-forwarding/destinations", "POST", {
      id: crypto.randomUUID(),
      address: "over-budget@example.test",
    });
    assert.equal(over.status, 429);
    assert.match(
      JSON.parse(await over.text()).error.message,
      /This workspace sent 20 forwarding confirmation emails in the last 24 hours/,
    );
    assert.equal(challenges(), WORKSPACE_CONFIRMATIONS_PER_DAY);
    const [budget] = await t.db
      .select()
      .from(forwardDestination)
      .where(eq(forwardDestination.address, "budget-0@example.test"));
    await t.db
      .update(forwardDestination)
      .set({ sentAt: Date.now() - 61_000 })
      .where(eq(forwardDestination.id, budget!.id));
    const overResend = await t.call(
      `/api/mail-forwarding/destinations/${budget!.id}/resend`,
      "POST",
      { revision: budget!.revision },
    );
    assert.equal(overResend.status, 429);
    assert.match(JSON.parse(await overResend.text()).error.message, /This workspace sent 20/);
    assert.equal(challenges(), WORKSPACE_CONFIRMATIONS_PER_DAY);
    // Sends older than a day leave both windows: the address may be asked again.
    const dayAgo = Date.now() - 25 * 60 * 60 * 1000;
    await t.db
      .update(forwardDestination)
      .set({ challengeSends: [dayAgo, dayAgo, dayAgo] })
      .where(eq(forwardDestination.id, input.id));
    await t.ok(await resend(3));
    assert.equal(challenges(), WORKSPACE_CONFIRMATIONS_PER_DAY + 1);
  } finally {
    await t.dispose();
  }
});
test("managed/internal destinations, foreign settings and non-admin access fail without tenant disclosure", async () => {
  const t = await setup();
  try {
    const domainId = crypto.randomUUID();
    await t.db.insert(domain).values({
      id: domainId,
      organizationId: t.foreignBox.organizationId,
      name: "other-managed.example.test",
      token: crypto.randomUUID(),
      state: "active",
      createdAt: new Date().toISOString(),
    });
    await t.db.insert(domainClaim).values({ domainId, name: "other-managed.example.test" });
    const errors: string[] = [];
    for (const address of [
      t.box.address,
      t.foreignBox.address,
      "unknown@senlo.me",
      "unknown@other-managed.example.test",
    ]) {
      const response = await t.call("/api/mail-forwarding/destinations", "POST", {
        id: crypto.randomUUID(),
        address,
      });
      assert.equal(response.status, 422);
      errors.push(await response.text());
    }
    assert.ok(
      errors.every(
        (body) => JSON.parse(body).error.message === JSON.parse(errors[0]!).error.message,
      ),
    );
    const created = await t.verified();
    assert.equal(
      (
        await t.call(
          `/api/mail-forwarding/destinations/${created.id}`,
          "GET",
          undefined,
          t.other.cookie,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await t.call(
          `/api/mail-forwarding/destinations/${created.id}/disable`,
          "POST",
          { revision: created.revision },
          t.other.cookie,
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await t.call(`/api/mail-forwarding/rules`, "POST", {
          id: crypto.randomUUID(),
          mailboxId: t.foreignBox.id,
          destinationId: created.id,
          name: "Foreign box",
          enabled: true,
          conditions: {},
        })
      ).status,
      404,
    );
    assert.equal((await t.request("/api/mail-forwarding/destinations")).status, 401);
    await t.db
      .update(member)
      .set({ role: "member" })
      .where(eq(member.organizationId, t.box.organizationId));
    assert.equal((await t.call("/api/mail-forwarding/destinations")).status, 403);
    assert.equal((await t.call("/api/mail-forwarding/rules")).status, 403);
    assert.equal((await t.call("/api/mail-forwarding/deliveries")).status, 403);
  } finally {
    await t.dispose();
  }
});
test("matching rules combine AND fields and deduplicate one destination; revision edits invalidate queued authority", async () => {
  const t = await setup();
  try {
    const destination = await t.verified(),
      first = await t.rule(destination.id),
      second = await t.rule(destination.id, {
        name: "Invoice subject",
        conditions: c.forwardConditionsSchema.parse({
          fromContains: "alice",
          toContains: "forwardowner",
          subjectContains: "Invoice",
          bodyContains: "Signed PDF",
        }),
      });
    await t.rule(destination.id, {
      name: "Nonmatching body",
      conditions: c.forwardConditionsSchema.parse({ bodyContains: "missing" }),
    });
    const fields = {
      from: "alice@example.test",
      to: t.box.address,
      subject: "Invoice today",
      text: "Signed PDF",
    };
    const matches = await matchingForwardDestinations(t.db, t.box.organizationId, t.box.id, fields);
    assert.equal(matches.length, 1);
    assert.equal(matches[0]!.matchingRules.length, 2);
    assert.deepEqual(
      new Set(matches[0]!.matchingRules.map((rule) => rule.id)),
      new Set([first.rule.id, second.rule.id]),
    );
    const id = crypto.randomUUID();
    await t.db.insert(mail).values({
      id,
      organizationId: t.box.organizationId,
      mailboxId: t.box.id,
      from: fields.from,
      to: fields.to,
      subject: fields.subject,
      text: fields.text,
      source: "inbound",
      receivedAt: new Date().toISOString(),
    });
    await t.db.insert(forwardDelivery).values({
      id: crypto.randomUUID(),
      organizationId: t.box.organizationId,
      mailId: id,
      mailboxId: t.box.id,
      destinationId: destination.id,
      destinationRevision: destination.revision,
      addressSnapshot: destination.address,
      envelopeFrom: fields.from,
      matchingRules: matches[0]!.matchingRules,
      nextAttemptAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const [delivery] = await t.db.select().from(forwardDelivery);
    assert.ok(delivery);
    assert.equal(
      await currentForwardDeliveryAuthority(
        t.db,
        t.box.organizationId,
        delivery,
        t.env.MAIL_DOMAIN,
      ),
      true,
    );
    const writes = await Promise.all([
      t.call(`/api/mail-forwarding/rules/${first.rule.id}`, "PUT", {
        ...c.forwardRuleEditInput.parse(first.rule),
        enabled: false,
      }),
      t.call(`/api/mail-forwarding/rules/${first.rule.id}`, "PUT", {
        ...c.forwardRuleEditInput.parse(first.rule),
        name: "Concurrent name",
      }),
    ]);
    assert.deepEqual(writes.map((row) => row.status).sort(), [200, 409]);
    // The second unchanged matching rule keeps this grouped receipt authorized.
    assert.equal(
      await currentForwardDeliveryAuthority(
        t.db,
        t.box.organizationId,
        delivery,
        t.env.MAIL_DOMAIN,
      ),
      true,
    );
    await t.ok(
      await t.call(`/api/mail-forwarding/rules/${second.rule.id}/remove`, "POST", {
        revision: second.rule.revision,
      }),
    );
    assert.equal(
      await currentForwardDeliveryAuthority(
        t.db,
        t.box.organizationId,
        delivery,
        t.env.MAIL_DOMAIN,
      ),
      false,
    );
    assert.equal((await t.db.select().from(forwardDelivery)).length, 1);
    assert.equal(
      (await t.db.select().from(category).where(eq(category.organizationId, t.box.organizationId)))
        .length,
      4,
    );
  } finally {
    await t.dispose();
  }
});
test("destination/rule limits are explicit and rule paging accounts for every configured rule", async () => {
  const t = await setup();
  try {
    const destination = await t.verified();
    for (let index = 0; index < c.MAX_FORWARD_RULES; index++)
      await t.rule(destination.id, { name: `Rule ${index}` });
    assert.equal(
      (
        await t.call("/api/mail-forwarding/rules", "POST", {
          id: crypto.randomUUID(),
          mailboxId: t.box.id,
          destinationId: destination.id,
          name: "Too many",
          enabled: true,
          conditions: {},
        })
      ).status,
      409,
    );
    let cursor: string | null = null;
    const ids = new Set<string>();
    do {
      const page = c.listForwardRules.response.parse(
        await (
          await t.ok(await t.call(`/api/mail-forwarding/rules${cursor ? `?cursor=${cursor}` : ""}`))
        ).json(),
      );
      for (const row of page.rules) {
        assert.equal(ids.has(row.id), false);
        ids.add(row.id);
      }
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(ids.size, c.MAX_FORWARD_RULES);
    // Concurrent registration at the cap cannot overflow the transactional limit.
    for (let index = 1; index < c.MAX_FORWARD_DESTINATIONS - 1; index++)
      await t.destination(`external-${index}@example.test`);
    const excess = await Promise.all([
      t.call("/api/mail-forwarding/destinations", "POST", {
        id: crypto.randomUUID(),
        address: "excess-a@example.test",
      }),
      t.call("/api/mail-forwarding/destinations", "POST", {
        id: crypto.randomUUID(),
        address: "excess-b@example.test",
      }),
    ]);
    assert.deepEqual(excess.map((response) => response.status).sort(), [200, 409]);
    assert.equal(
      (
        await t.db
          .select()
          .from(forwardDestination)
          .where(eq(forwardDestination.organizationId, t.box.organizationId))
      ).length,
      c.MAX_FORWARD_DESTINATIONS,
    );
    assert.equal(
      (
        await t.db
          .select()
          .from(forwardRule)
          .where(
            and(
              eq(forwardRule.organizationId, t.box.organizationId),
              eq(forwardRule.destinationId, destination.id),
            ),
          )
      ).length,
      c.MAX_FORWARD_RULES,
    );
  } finally {
    await t.dispose();
  }
});
test("delivery authority rechecks current receiving domain ownership and refuses imported or newly internal destinations", async () => {
  const t = await setup();
  try {
    const name = "owned-forward.example.test",
      domainId = crypto.randomUUID(),
      address = `owner@${name}`;
    await t.db.insert(domain).values({
      id: domainId,
      organizationId: t.box.organizationId,
      name,
      token: crypto.randomUUID(),
      state: "active",
      createdAt: new Date().toISOString(),
    });
    await t.db.insert(domainClaim).values({ domainId, name });
    await t.db.update(mailbox).set({ address }).where(eq(mailbox.id, t.box.id));
    const destination = await t.verified(),
      configured = await t.rule(destination.id),
      mailId = crypto.randomUUID();
    await t.db.insert(mail).values({
      id: mailId,
      organizationId: t.box.organizationId,
      mailboxId: t.box.id,
      from: "sender@example.test",
      to: address,
      subject: "Incoming",
      text: "Body",
      source: "inbound",
      receivedAt: new Date().toISOString(),
    });
    await t.db.insert(forwardDelivery).values({
      id: crypto.randomUUID(),
      organizationId: t.box.organizationId,
      mailId,
      mailboxId: t.box.id,
      destinationId: destination.id,
      destinationRevision: destination.revision,
      addressSnapshot: destination.address,
      envelopeFrom: "sender@example.test",
      matchingRules: [{ id: configured.rule.id, revision: configured.rule.revision }],
      nextAttemptAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const [delivery] = await t.db.select().from(forwardDelivery);
    assert.ok(delivery);
    assert.equal(await currentForwardDeliveryAuthority(t.db, t.box.organizationId, delivery), true);
    await t.db.delete(domainClaim).where(eq(domainClaim.name, name));
    assert.equal(
      await currentForwardDeliveryAuthority(t.db, t.box.organizationId, delivery),
      false,
    );
    await t.db.insert(domainClaim).values({ domainId, name });
    await t.db.update(mail).set({ source: "import" }).where(eq(mail.id, mailId));
    assert.equal(
      await currentForwardDeliveryAuthority(t.db, t.box.organizationId, delivery),
      false,
    );
    await t.db.update(mail).set({ source: "inbound" }).where(eq(mail.id, mailId));
    const internalDomainId = crypto.randomUUID();
    await t.db.insert(domain).values({
      id: internalDomainId,
      organizationId: t.foreignBox.organizationId,
      name: "example.test",
      token: crypto.randomUUID(),
      state: "active",
      createdAt: new Date().toISOString(),
    });
    await t.db.insert(domainClaim).values({ domainId: internalDomainId, name: "example.test" });
    assert.equal(
      await currentForwardDeliveryAuthority(t.db, t.box.organizationId, delivery),
      false,
    );
  } finally {
    await t.dispose();
  }
});

test("destinations on either platform domain are refused as internal", async () => {
  const t = await createTestApp({ PUBLIC_MAIL_DOMAIN: "senlo.test" });
  try {
    const signedUp = await t.signUp("platform-forward@example.test", "PlatformForward");
    const cookie = await t.verifyEmail("platform-forward@example.test", signedUp.cookie);
    for (const address of [
      "abuse@senlo.test",
      "postmaster@SENLO.test",
      "someone@mx.senlo.test",
      "unknown@senlo.me",
    ]) {
      const response = await t.request("/api/mail-forwarding/destinations", {
        cookie,
        method: "POST",
        body: JSON.stringify({ id: crypto.randomUUID(), address }),
      });
      assert.equal(response.status, 422, address);
    }
    assert.equal(t.lastEmail("abuse@senlo.test"), undefined);
    const outside = await t.request("/api/mail-forwarding/destinations", {
      cookie,
      method: "POST",
      body: JSON.stringify({ id: crypto.randomUUID(), address: "friend@senlo.test.example" }),
    });
    assert.equal(outside.status, 200, await outside.clone().text());
  } finally {
    await t.dispose();
  }
});
