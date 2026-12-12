import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";

/** Each D1 statement is a network round trip in production, so the guards in
 * front of every workspace route must not repeat reads or run independent ones
 * one after another. */
type Read = { sql: string; overlapped: boolean };
/** Records every D1 statement and counts round trips: a statement that starts
 * while none is in flight waits for a new one. */
function traceReads(env: { DB: D1Database }) {
  const raw = env.DB;
  const reads: Read[] = [];
  const active = new Set<Read>();
  let rounds = 0;
  const track = (sql: string, run: () => Promise<unknown>) => {
    if (active.size === 0) rounds++;
    const entry = { sql, overlapped: active.size > 0 };
    for (const other of active) other.overlapped = true;
    reads.push(entry);
    active.add(entry);
    return run().finally(() => active.delete(entry));
  };
  const statement = (s: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(s, {
      get(target, property) {
        if (property === "bind") return (...v: unknown[]) => statement(target.bind(...v), sql);
        if (["run", "all", "first", "raw"].includes(String(property)))
          return (...args: unknown[]) =>
            track(sql, () => Reflect.apply(Reflect.get(target, property), target, args));
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  env.DB = new Proxy(raw, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => statement(target.prepare(sql), sql);
      if (property === "batch")
        return (statements: D1PreparedStatement[]) =>
          track(`batch of ${statements.length}`, () => target.batch(statements));
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    reads,
    rounds: () => rounds,
    reset() {
      reads.length = 0;
      rounds = 0;
    },
    matching: (pattern: RegExp) => reads.filter((read) => pattern.test(read.sql)),
    describe: () => reads.map((read) => read.sql.replace(/\s+/g, " ").slice(0, 70)).join("\n"),
  };
}

/** Each D1 statement is a network round trip in production, so the guards in
 * front of every workspace route must not repeat reads or run independent ones
 * one after another. */
test("workspace guards read each fact once and overlap the independent reads", async () => {
  const t = await createTestApp({ TERMS_VERSION: "2026-10-29" });
  try {
    const owner = await t.signUp("round-trips@example.test");
    assert.equal((await t.request("/api/events", { cookie: owner.cookie })).status, 200);
    const trace = traceReads(t.env);

    const session = await t.request("/api/auth/get-session", { cookie: owner.cookie });
    assert.equal(session.status, 200);
    assert.equal(session.headers.get("set-auth-jwt"), null);

    trace.reset();
    assert.equal((await t.request("/api/events", { cookie: owner.cookie })).status, 200);
    const { matching } = trace;
    assert.equal(matching(/\bjwks\b/).length, 0, "no token signing per request");
    assert.equal(matching(/\boauth_resource\b/).length, 0, "the OAuth resource seed is remembered");
    assert.equal(
      trace.reads.filter((read) => /from "user"/.test(read.sql) && !/from "session"/.test(read.sql))
        .length,
      0,
      "the session is read with its user",
    );
    const actor = matching(/FROM account_security s\b/);
    const terms = matching(/FROM terms_acceptance/);
    const membership = matching(/from "member"/);
    assert.equal(actor.length, 1, "the security actor is read once");
    assert.equal(terms.length, 1);
    assert.equal(membership.length, 1);
    for (const read of [...actor, ...terms, ...membership])
      assert.ok(read.overlapped, `runs alongside the other guard reads: ${read.sql.slice(0, 40)}`);
    // Suspension (ADR 0154) is a column of the actor read, not a round of its own.
    assert.deepEqual(
      matching(/\boperator_restriction\b/),
      actor,
      "suspension is read with the actor",
    );
    // Session and user; actor, terms and member; the handler's own read.
    assert.equal(trace.rounds(), 3, trace.describe());
  } finally {
    await t.dispose();
  }
});

test("the active organization comes back in one batch, exactly as Better Auth returns it", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("full-org-owner@example.test", "Owner");
    owner.cookie = await t.verifyEmail("full-org-owner@example.test", owner.cookie);
    const fast = () =>
      t.request("/api/auth/organization/get-full-organization", { cookie: owner.cookie });
    const org = (await (await fast()).json()) as { id: string };
    // A teammate, an accepted invitation and a pending one.
    for (const email of ["full-org-mate@example.test", "full-org-pending@example.test"])
      assert.equal(
        (
          await t.request("/api/auth/organization/invite-member", {
            method: "POST",
            cookie: owner.cookie,
            body: JSON.stringify({ email, role: "member" }),
          })
        ).status,
        200,
      );
    const link = t.lastEmail("full-org-mate@example.test")!.link!;
    const invitationId = decodeURIComponent(link.split("/accept-invitation/")[1]!);
    const mate = await t.signUp("full-org-mate@example.test", "Mate");
    mate.cookie = await t.verifyEmail("full-org-mate@example.test", mate.cookie);
    const accepted = await t.request("/api/auth/organization/accept-invitation", {
      method: "POST",
      cookie: mate.cookie,
      body: JSON.stringify({ invitationId }),
    });
    assert.equal(accepted.status, 200);

    // Naming the organization takes Better Auth's own endpoint.
    const reference = await t.request(
      `/api/auth/organization/get-full-organization?organizationId=${encodeURIComponent(org.id)}`,
      { cookie: owner.cookie },
    );
    assert.equal(reference.status, 200);
    const trace = traceReads(t.env);
    await fast();
    trace.reset();
    const response = await fast();
    assert.equal(response.status, 200);
    const body = (await response.json()) as { members: unknown[]; invitations: unknown[] };
    assert.deepEqual(body, await reference.json());
    assert.equal(body.members.length, 2);
    assert.equal(body.invitations.length, 2);
    // Session; suspension; actor and terms; the organization batch.
    assert.equal(trace.rounds(), 4, trace.describe());
    assert.equal(trace.matching(/from "user" where/).length, 0, "users come with their members");
    assert.equal(trace.matching(/^batch of 3$/).length, 1);
  } finally {
    await t.dispose();
  }
});

test("a removed member's active organization still takes Better Auth's refusal", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("full-org-removed@example.test");
    const org = (await (
      await t.request("/api/auth/organization/get-full-organization", { cookie: owner.cookie })
    ).json()) as { id: string };
    await t.env.DB.prepare("DELETE FROM member WHERE organization_id=?").bind(org.id).run();
    const refused = await t.request("/api/auth/organization/get-full-organization", {
      cookie: owner.cookie,
    });
    assert.equal(refused.status, 403);
    const cleared = await t.env.DB.prepare(
      "SELECT active_organization_id AS id FROM session WHERE user_id=(SELECT id FROM user WHERE email=?)",
    )
      .bind("full-org-removed@example.test")
      .first<{ id: string | null }>();
    assert.equal(cleared?.id, null);
  } finally {
    await t.dispose();
  }
});

test("concurrent first requests on a fresh database both seed the OAuth resource", async () => {
  const t = await createTestApp();
  try {
    const responses = await Promise.all(
      Array.from({ length: 4 }, () => t.request("/api/auth/get-session")),
    );
    assert.deepEqual(
      responses.map((response) => response.status),
      [200, 200, 200, 200],
    );
    const rows = await t.env.DB.prepare("SELECT count(*) AS n FROM oauth_resource").first<{
      n: number;
    }>();
    assert.equal(rows?.n, 1);
  } finally {
    await t.dispose();
  }
});
