import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";

type Statement = { sql: string; params: unknown[] };

/** Runs requests while recording every D1 statement, then returns each
 * statement's query plan. Plans are read on the test's fresh database, which
 * has no planner statistics, like a newly migrated hosted database. */
async function plans(
  t: Awaited<ReturnType<typeof createTestApp>>,
  run: () => Promise<unknown>,
  pattern: RegExp,
) {
  const raw = t.env.DB;
  const seen: Statement[] = [];
  const statement = (s: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(s, {
      get(target, property) {
        if (property === "bind")
          return (...params: unknown[]) => {
            if (pattern.test(sql)) seen.push({ sql, params });
            return statement(target.bind(...params), sql);
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  t.env.DB = new Proxy(raw, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => statement(target.prepare(sql), sql);
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  try {
    await run();
  } finally {
    t.env.DB = raw;
  }
  const result: { sql: string; plan: string }[] = [];
  for (const { sql, params } of seen) {
    const steps = await raw
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .bind(...params)
      .all<{ detail: string }>();
    result.push({
      sql,
      plan: steps.results.map((step) => step.detail).join(" | "),
    });
  }
  return result;
}

test("mail lists, counts, cursors, events and deletion checks use their workspace indexes", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("plans@example.test", "Plans");
    const get = (path: string) => t.request(path, { cookie: owner.cookie });
    assert.equal((await get("/api/mailboxes")).status, 200);
    const box = await t.env.DB.prepare("SELECT id, organization_id, address FROM mailbox").first<{
      id: string;
      organization_id: string;
      address: string;
    }>();
    await t.env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
       INSERT INTO mail(id, organization_id, mailbox_id, sender, recipient, subject, body, received_at, starred, unread, folder)
       SELECT printf('plan-%02d', i), ?1, ?2, 'sender@example.test', ?3, 'Plan ' || i, 'body',
         '2026-10-28T09:00:00.000Z', i % 3 = 0, i % 2 = 0, CASE WHEN i > 55 THEN 'trash' ELSE 'inbox' END FROM n`,
    )
      .bind(box!.organization_id, box!.id, box!.address)
      .run();

    const badge = await plans(t, () => get("/api/mailboxes"), /\bfrom "mail(box)?"/i);
    const count = badge.find((row) => /count\(\*\)/i.test(row.sql))!;
    assert.match(count.plan, /COVERING INDEX mail_org_unread_awake/, count.plan);
    for (const row of badge.filter((row) => /from "mailbox"/i.test(row.sql)))
      assert.match(row.plan, /mailbox_org|mailbox_default_org/, row.plan);

    const inbox = await plans(t, () => get("/api/mail?folder=inbox"), /from "mail"/i);
    assert.match(inbox[0]!.plan, /mail_org_folder_listed/, inbox[0]!.plan);
    assert.doesNotMatch(inbox[0]!.plan, /TEMP B-TREE/, "the index already orders the page");

    const starred = await plans(t, () => get("/api/mail?starred=true"), /from "mail"/i);
    assert.match(starred[0]!.plan, /mail_org_starred_listed/, starred[0]!.plan);
    assert.doesNotMatch(starred[0]!.plan, /TEMP B-TREE/, starred[0]!.plan);

    // Equal timestamps: the cursor seeks the listed-order range, then (listed, id).
    const first = (await (await get("/api/mail?folder=inbox")).json()) as {
      nextCursor: string;
    };
    const deep = await plans(
      t,
      () => get(`/api/mail?folder=inbox&cursor=${first.nextCursor}`),
      /from "mail"/i,
    );
    assert.match(deep.at(-1)!.plan, /mail_org_folder_listed .*<expr><\?/, deep.at(-1)!.plan);

    // Storage usage never reads message bodies or file rows.
    const storage = await plans(t, () => get("/api/storage"), /FROM mail WHERE organization_id/);
    assert.equal(
      storage[0]!.plan.match(/COVERING INDEX/g)?.length,
      4,
      `every usage term is covered: ${storage[0]!.plan}`,
    );
    assert.match(storage[0]!.plan, /mail_org_body_bytes/);

    const events = await plans(t, () => get("/api/events"), /from "calendar_event"/i);
    assert.match(events[0]!.plan, /event_org_instant/, events[0]!.plan);
    assert.doesNotMatch(events[0]!.plan, /TEMP B-TREE/, "the index orders events by instant");

    await t.env.DB.prepare(
      `INSERT INTO mail (id, organization_id, mailbox_id, sender, recipient, header_to, headers_known, subject, body, received_at, rfc_message_id)
       VALUES ('plan-root', ?1, ?2, 'friend@example.test', ?3, json_array(?3), 1, 'Plan', 'Hi', '2026-11-27T00:00:00.000Z', '<plan@example.test>')`,
    )
      .bind(box!.organization_id, box!.id, box!.address)
      .run();
    const thread = await plans(t, () => get("/api/mail/plan-root/conversation"), /WITH RECURSIVE/);
    assert.equal(thread.length, 1);
    assert.match(thread[0]!.plan, /mail_local_parent/, thread[0]!.plan);
    assert.match(thread[0]!.plan, /mail_rfc_child/, "replies are found by their parent Message-ID");
    assert.doesNotMatch(thread[0]!.plan, /SCAN child\b/, thread[0]!.plan);

    const emptied = await plans(
      t,
      () =>
        t.request("/api/mail/trash/empty", {
          cookie: owner.cookie,
          method: "POST",
          body: JSON.stringify({ workspaceId: box!.organization_id }),
        }),
      /^\s*DELETE FROM mail WHERE/,
    );
    assert.ok(emptied.length > 0);
    for (const row of emptied) {
      assert.match(row.plan, /mail_org_reply/, "reply drafts are found by index");
      assert.doesNotMatch(row.plan, /SCAN d\b/, row.plan);
    }
  } finally {
    await t.dispose();
  }
});
