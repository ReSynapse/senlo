import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createTestApp, denyAll, mergeCookies } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import {
  domain,
  domainClaim,
  mailbox,
  member,
  mailSendAttempt,
} from "../../src/worker/db/schema/index.ts";
import { publicMailDomain, publicSignupEnabled } from "../../src/worker/public-mail.ts";
import { sendOwnedDraft } from "../../src/worker/mail-send.ts";
import { sendInput } from "../support/send.ts";
import { HOSTED_TURNSTILE, stubSiteverify } from "../support/turnstile.ts";

const publicConfig = {
  PUBLIC_SIGNUP_ENABLED: "true",
  PUBLIC_MAIL_DOMAIN: "senlo.test",
  MAIL_DOMAIN: "example.org",
  WORKSPACE_OWNER_EMAIL: "owner@example.org",
  TERMS_VERSION: "2026-10-29",
};
async function account(t: Awaited<ReturnType<typeof createTestApp>>, email: string) {
  const signup = await t.signUp(email, "Public User");
  return { cookie: await t.verifyEmail(email, signup.cookie) };
}
async function newWorkspace(
  t: Awaited<ReturnType<typeof createTestApp>>,
  cookie: string,
  slug: string,
) {
  const created = await t.request("/api/auth/organization/create", {
    method: "POST",
    cookie,
    body: JSON.stringify({ name: slug, slug }),
  });
  assert.equal(created.status, 200, await created.clone().text());
  const org = (await created.json()) as { id: string };
  const switched = await t.request("/api/auth/organization/set-active", {
    method: "POST",
    cookie: mergeCookies(cookie, created),
    body: JSON.stringify({ organizationId: org.id }),
  });
  assert.equal(switched.status, 200);
  return { id: org.id, cookie: mergeCookies(mergeCookies(cookie, created), switched) };
}
function claim(t: Awaited<ReturnType<typeof createTestApp>>, cookie: string, localPart: string) {
  return t.request("/api/mailboxes/default", {
    method: "POST",
    cookie,
    body: JSON.stringify({ localPart }),
  });
}
test("public configuration requires a distinct platform domain", () => {
  assert.throws(() => publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: "true" } as never));
  for (const PUBLIC_MAIL_DOMAIN of ["example.org", "bad@name", "dev"])
    assert.throws(() => publicMailDomain({ ...publicConfig, PUBLIC_MAIL_DOMAIN } as never));
  // Hosted (any APP_ENV but development) public signup also requires Turnstile (ADR 0155).
  assert.throws(() => publicSignupEnabled(publicConfig as never), /requires Turnstile/);
  assert.equal(publicSignupEnabled({ ...publicConfig, ...HOSTED_TURNSTILE } as never), true);
});

test("public address admission requires verification, owner role and the enabled gate", async () => {
  const t = await createTestApp(publicConfig);
  try {
    const raw = await t.signUp("unverified@example.test");
    assert.equal((await claim(t, raw.cookie, "unverified")).status, 403);
    const a = { cookie: await t.verifyEmail("unverified@example.test", raw.cookie) };
    const session = (await (
      await t.request("/api/auth/get-session", { cookie: a.cookie })
    ).json()) as { user: { id: string }; session: { activeOrganizationId: string } };
    const db = createDb(t.env.DB);
    await db
      .update(member)
      .set({ role: "admin" })
      .where(
        and(
          eq(member.userId, session.user.id),
          eq(member.organizationId, session.session.activeOrganizationId),
        ),
      );
    assert.equal((await claim(t, a.cookie, "unverified")).status, 403);
    await db.update(member).set({ role: "owner" }).where(eq(member.userId, session.user.id));
    t.env.PUBLIC_SIGNUP_ENABLED = "false";
    assert.equal((await claim(t, a.cookie, "unverified")).status, 403);
    t.env.PUBLIC_SIGNUP_ENABLED = "true";
    t.env.AUTH_RATE_LIMITER = denyAll();
    assert.equal((await claim(t, a.cookie, "unverified")).status, 429);
  } finally {
    await t.dispose();
  }
});

test("platform domains cannot be connected, bought or taken over through stale verified rows", async () => {
  let calls = 0;
  const t = await createTestApp(publicConfig, {
    domains: () => ({
      quote: async () => {
        calls++;
        throw new Error("Must not quote");
      },
      txt: async () => {
        calls++;
        return [];
      },
      zone: async () => {
        calls++;
        throw new Error("Must not setup");
      },
      setup: async () => {
        calls++;
        return true;
      },
      register: async () => {
        calls++;
      },
      registration: async () => "pending",
    }),
  });
  try {
    const a = await account(t, "namespace@example.test");
    for (const name of ["senlo.test", "child.senlo.test"])
      assert.equal(
        (
          await t.request("/api/domains", {
            cookie: a.cookie,
            method: "POST",
            body: JSON.stringify({ name }),
          })
        ).status,
        409,
      );
    const db = createDb(t.env.DB),
      [membership] = await db.select().from(member);
    const id = crypto.randomUUID();
    await db.insert(domain).values({
      id,
      organizationId: membership!.organizationId,
      name: "senlo.test",
      token: "stale",
      state: "active",
      createdAt: new Date().toISOString(),
    });
    await db.insert(domainClaim).values({ name: "senlo.test", domainId: id });
    for (const action of ["verify", "setup"])
      assert.equal(
        (
          await t.request(`/api/domains/${id}/${action}`, {
            cookie: a.cookie,
            method: "POST",
            body: "{}",
          })
        ).status,
        409,
      );
    assert.equal(
      (
        await t.request("/api/mailboxes", {
          cookie: a.cookie,
          method: "POST",
          body: JSON.stringify({ domainId: id, localPart: "stolen", name: "Stolen" }),
        })
      ).status,
      422,
    );
    assert.equal(calls, 0);
  } finally {
    await t.dispose();
  }
});

test("public workspace sending budgets are atomic, survive retries, and constrain every sender", async () => {
  const t = await createTestApp(publicConfig);
  try {
    const a = await account(t, "quota@example.test");
    const response = await claim(t, a.cookie, "quota");
    assert.equal(response.status, 201, await response.clone().text());
    const box = ((await response.json()) as { mailbox: { id: string } }).mailbox;
    const session = (await (
      await t.request("/api/auth/get-session", { cookie: a.cookie })
    ).json()) as {
      user: { id: string; emailVerified: boolean };
      session: { activeOrganizationId: string };
    };
    const make = async (to = "recipient@example.test") => {
      const r = await t.request("/api/mail/drafts", {
        cookie: a.cookie,
        method: "POST",
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          mailboxId: box.id,
          to,
          subject: "Public mail",
          text: "Hello",
        }),
      });
      assert.equal(r.status, 201, await r.clone().text());
      return ((await r.json()) as { message: { id: string } }).message.id;
    };
    const crowded = await make(
      Array.from({ length: 11 }, (_, i) => `p${i}@example.test`).join(", "),
    );
    assert.equal(
      (
        await t.request(`/api/mail/${crowded}/send`, {
          cookie: a.cookie,
          method: "POST",
          body: JSON.stringify(await sendInput(t, crowded)),
        })
      ).status,
      422,
    );
    const db = createDb(t.env.DB),
      now = Date.now();
    const history = Array.from({ length: 49 }, () => ({
      id: crypto.randomUUID(),
      organizationId: session.session.activeOrganizationId,
      origin: "live" as const,
      state: "accepted" as const,
      createdAt: now,
      updatedAt: now,
      snapshot: {
        from: "quota@senlo.test",
        to: "recipient@example.test",
        cc: "",
        bcc: "",
        subject: "Past",
        revision: 0,
        payloadHash: "0".repeat(64),
        attachmentRevision: 0,
      },
    }));
    for (let i = 0; i < history.length; i += 5)
      await db.insert(mailSendAttempt).values(history.slice(i, i + 5));
    const ids = [await make(), await make()];
    const inputs = await Promise.all(ids.map((id) => sendInput(t, id)));
    const sends = await Promise.all(
      ids.map((id, i) =>
        t.request(`/api/mail/${id}/send`, {
          cookie: a.cookie,
          method: "POST",
          body: JSON.stringify(inputs[i]),
        }),
      ),
    );
    assert.deepEqual(sends.map((r) => r.status).sort(), [200, 429]);
    assert.equal(t.outbox.filter((m) => m.template === "user-message").length, 1);
    const winner = sends[0]!.status === 200 ? 0 : 1;
    assert.equal(
      (
        await t.request(`/api/mail/${ids[winner]}/send`, {
          cookie: a.cookie,
          method: "POST",
          body: JSON.stringify(inputs[winner]),
        })
      ).status,
      200,
    );
    assert.equal(t.outbox.filter((m) => m.template === "user-message").length, 1);
    // Rolling window expiration restores capacity without deleting the audit history.
    await db.update(mailSendAttempt).set({ createdAt: now - 25 * 60 * 60 * 1000 });
    const remaining = ids[1 - winner]!;
    const sent = await sendOwnedDraft(
      t.env,
      db,
      session.session.activeOrganizationId,
      remaining,
      session.user,
      { provider: "test", send: async () => {} },
      await sendInput(t, remaining),
    );
    assert.equal(sent.attempt.state, "accepted");
  } finally {
    await t.dispose();
  }
});

test("an enrolled hosted public account needs a fresh protected claim before receiving mail", async (context) => {
  stubSiteverify(context);
  const { enrollFixtureAccountProtection, requestWithFixtureActionProof } =
    await import("../support/account-protection.ts");
  const { receiveInbound } = await import("../../src/worker/inbound.ts");
  const t = await createTestApp({
    ...publicConfig,
    ...HOSTED_TURNSTILE,
    APP_ENV: "staging",
    SIGNUP_INVITE_CODE: "Hosted-Fixture-Friends",
  });
  try {
    const a = await account(t, "assured-public@example.test");
    const cookie = await enrollFixtureAccountProtection(t, a.cookie, "correct-horse-battery");
    const response = await requestWithFixtureActionProof(t, "/api/mailboxes/default", {
      cookie,
      method: "POST",
      body: JSON.stringify({ localPart: "assured" }),
    });
    assert.equal(response.status, 201, await response.clone().text());
    const box = ((await response.json()) as { mailbox: { id: string } }).mailbox;
    const bytes = new TextEncoder().encode(
      "From: sender@example.test\r\nTo: assured@senlo.test\r\nSubject: First incoming message\r\nMessage-ID: <public-inbound@example.test>\r\n\r\nWelcome to your mailbox.",
    );
    let rejection: string | null = null;
    const message = (to: string) =>
      ({
        from: "sender@example.test",
        to,
        rawSize: bytes.length,
        raw: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(bytes);
            c.close();
          },
        }),
        headers: new Headers(),
        setReject(reason: string) {
          rejection = reason;
        },
      }) as ForwardableEmailMessage;
    const tasks: Promise<unknown>[] = [];
    await receiveInbound(message("assured@senlo.test"), t.env, {
      waitUntil: (p) => {
        tasks.push(p);
      },
    });
    await Promise.all(tasks);
    assert.equal(rejection, null);
    const mail = (await (await t.request("/api/mail", { cookie })).json()) as {
      messages: { mailboxId: string; subject: string; hasOriginal: boolean }[];
    };
    assert.equal(mail.messages.length, 1);
    assert.equal(mail.messages[0]!.mailboxId, box.id);
    assert.equal(mail.messages[0]!.hasOriginal, true);
    await receiveInbound(message("unknown@senlo.test"), t.env, { waitUntil: () => {} });
    assert.equal(rejection, "Unknown mailbox.");
    // Signup can close without revoking existing address delivery authority.
    t.env.PUBLIC_SIGNUP_ENABLED = "false";
    await receiveInbound(message("assured@senlo.test"), t.env, { waitUntil: () => {} });
    assert.equal(await t.env.DB.prepare("SELECT count(*) AS n FROM mail").first<number>("n"), 1);
  } finally {
    await t.dispose();
  }
});

test("a public account's custom-domain workspace stays inside its account send limits", async () => {
  const t = await createTestApp(publicConfig);
  try {
    const db = createDb(t.env.DB);
    const a = await account(t, "second-space@example.test");
    assert.equal((await claim(t, a.cookie, "secondspace")).status, 201);
    const session = (await (
      await t.request("/api/auth/get-session", { cookie: a.cookie })
    ).json()) as { user: { id: string } };
    // A second workspace with only a custom-domain address and no platform mailbox.
    const second = await newWorkspace(t, a.cookie, "second-space");
    const custom = { id: crypto.randomUUID(), organizationId: second.id, userId: null };
    await db.insert(mailbox).values({ ...custom, address: "me@custom.example.test", name: "Me" });
    const send = async (cookie: string, mailboxId: string, to = "recipient@example.test") => {
      const r = await t.request("/api/mail/drafts", {
        cookie,
        method: "POST",
        body: JSON.stringify({
          requestId: crypto.randomUUID(),
          mailboxId,
          to,
          subject: "Second space",
          text: "Hello",
        }),
      });
      assert.equal(r.status, 201, await r.clone().text());
      const id = ((await r.json()) as { message: { id: string } }).message.id;
      return t.request(`/api/mail/${id}/send`, {
        cookie,
        method: "POST",
        body: JSON.stringify(await sendInput(t, id)),
      });
    };
    const crowded = Array.from({ length: 11 }, (_, i) => `p${i}@example.test`).join(", ");
    const tooMany = await send(second.cookie, custom.id, crowded);
    assert.equal(tooMany.status, 422);
    assert.match(await tooMany.text(), /at most 10 recipients/);
    const spent = t.env.DB.prepare(
      "INSERT INTO public_send_usage (attempt_id,user_id,created_at) VALUES (?,?,?)",
    );
    await t.env.DB.batch(
      Array.from({ length: 49 }, () =>
        spent.bind(crypto.randomUUID(), session.user.id, Date.now()),
      ),
    );
    assert.equal((await send(second.cookie, custom.id)).status, 200);
    const refused = await send(second.cookie, custom.id);
    assert.equal(refused.status, 429);
    assert.match(await refused.text(), /Your account reached its limit/);

    // The configured operator's private business workspace keeps its unlimited path.
    const owner = await account(t, "owner@example.org");
    const ownerSession = (await (
      await t.request("/api/auth/get-session", { cookie: owner.cookie })
    ).json()) as { user: { id: string }; session: { activeOrganizationId: string } };
    const business = {
      id: crypto.randomUUID(),
      organizationId: ownerSession.session.activeOrganizationId,
      userId: null,
    };
    await db.insert(mailbox).values({ ...business, address: "team@example.org", name: "Team" });
    await t.env.DB.batch(
      Array.from({ length: 50 }, () =>
        spent.bind(crypto.randomUUID(), ownerSession.user.id, Date.now()),
      ),
    );
    assert.equal((await send(owner.cookie, business.id, crowded)).status, 200);
    assert.equal(
      await t.env.DB.prepare("SELECT count(*) AS n FROM public_send_usage WHERE user_id = ?")
        .bind(ownerSession.user.id)
        .first<number>("n"),
      50,
      "operator sends are not charged",
    );
  } finally {
    await t.dispose();
  }
});
