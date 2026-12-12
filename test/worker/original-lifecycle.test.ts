import assert from "node:assert/strict";
import { test } from "node:test";
import { and, eq, lt, sql } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailbox, mailOriginal } from "../../src/worker/db/schema/index.ts";
import { receiveInbound } from "../../src/worker/inbound.ts";
import {
  preserveIncomingOriginal,
  sweepInboundOriginals,
} from "../../src/worker/inbound-originals.ts";
import { originalBytes } from "../../src/worker/mail-transfer.ts";
import { assertRetiredThenPurged, retiredAt } from "../support/object-purge.ts";

const day = 24 * 60 * 60 * 1000;
async function setup() {
  const t = await createTestApp(),
    owner = await t.signUp("lifecycle-owner@example.test"),
    db = createDb(t.env.DB);
  await t.request("/api/mailboxes", { cookie: owner.cookie });
  const [first] = await db.select().from(mailbox);
  assert.ok(first);
  const box = first;
  const raw = (id: string) =>
    new TextEncoder().encode(
      [
        "From: sender@external.example.test",
        `To: ${box.address}`,
        "Subject: Original lifecycle",
        `Message-ID: <${id}@external.example.test>`,
        "Date: Mon, 1 Jan 2024 09:30:00 +0000",
        "",
        "Exact source body",
        "",
      ].join("\r\n"),
    );
  async function deliver(bytes: Uint8Array) {
    let rejected: string | null = null;
    const receipt = await receiveInbound(
      {
        from: "sender@external.example.test",
        to: box.address,
        rawSize: bytes.length,
        raw: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        headers: new Headers(),
        setReject(reason) {
          rejected = reason;
        },
        forward: async () => ({ messageId: "unused" }),
        reply: async () => ({ messageId: "unused" }),
      },
      t.env,
      { waitUntil() {} },
      { dispatchForwarding: false },
    );
    return { receipt, rejected };
  }
  async function call(path: string, method = "GET", body?: unknown) {
    const response = await t.request(path, {
      cookie: owner.cookie,
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.ok(response.ok, `Lifecycle request failed (${response.status}).`);
    return response;
  }
  return { ...t, db, box, owner, raw, deliver, call };
}

test("live ingestion keeps published originals and cleans only abandoned/deleted live reservations after one day", async () => {
  const t = await setup();
  try {
    const bytes = t.raw("live"),
      live = await t.deliver(bytes);
    assert.equal(live.rejected, null);
    assert.ok(live.receipt);
    const [published] = await t.db
      .select()
      .from(mailOriginal)
      .where(eq(mailOriginal.mailId, live.receipt.mailId));
    assert.equal(published!.ingestion, "inbound");
    const abandoned = await preserveIncomingOriginal(
      t.env,
      t.box,
      crypto.randomUUID(),
      t.raw("abandoned"),
      { from: "sender@external.example.test", to: t.box.address },
      new Date().toISOString(),
    );
    assert.equal(abandoned.ingestion, "inbound");
    assert.equal(await sweepInboundOriginals(t.env, Date.now() + day - 60_000), 0);
    assert.ok(await t.env.MAIL_FILES!.get(abandoned.objectKey));
    assert.equal(await sweepInboundOriginals(t.env, Date.now() + day + 60_000), 1);
    // Retired, not deleted: Time Travel may still restore its row (ADR 0157).
    assert.ok(await t.env.MAIL_FILES!.head(abandoned.objectKey));
    assert.notEqual(await retiredAt(t.env, abandoned.objectKey), null);
    assert.equal(
      (await t.db.select().from(mailOriginal).where(eq(mailOriginal.id, abandoned.id))).length,
      0,
    );
    assert.deepEqual(await originalBytes(t.env, published!), bytes);
    await t.db.delete(mail).where(eq(mail.id, live.receipt.mailId));
    assert.equal(await sweepInboundOriginals(t.env, Date.now() + day + 60_000), 1);
    await assertRetiredThenPurged(t.env, "originals/");
  } finally {
    await t.dispose();
  }
});

test("cleanup winning before inbound publication prevents a message from referencing removed source evidence", async () => {
  const t = await setup();
  try {
    const binding = t.env.DB;
    let intercepted = false;
    t.env.DB = new Proxy(binding, {
      get(target, key) {
        if (key === "batch")
          return async (statements: D1PreparedStatement[]) => {
            if (!intercepted) {
              intercepted = true;
              await t.db.update(mailOriginal).set({ createdAt: Date.now() - day - 60_000 });
              assert.equal(await sweepInboundOriginals(t.env), 1);
            }
            return binding.batch(statements);
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(
      t.deliver(t.raw("cleanup-publication-race")),
      /publication was not confirmed/,
    );
    assert.equal(intercepted, true);
    assert.equal((await t.db.select().from(mail)).length, 0);
    assert.equal((await t.db.select().from(mailOriginal)).length, 0);
    await assertRetiredThenPurged(t.env, "originals/");
  } finally {
    await t.dispose();
  }
});

test("cleanup's bound D1 lookup stays selective among published originals and retained import orphans", async () => {
  const t = await setup();
  try {
    await t.env.DB.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<1000)
      INSERT INTO mail(id,organization_id,mailbox_id,sender,recipient,subject,body,received_at,source,has_original)
      SELECT 'published-'||v,?,?,'sender@example.test','planner@example.test','Synthetic','Synthetic','2024-01-01T00:00:00.000Z','inbound',1 FROM n`)
      .bind(t.box.organizationId, t.box.id)
      .run();
    await t.env.DB.prepare(`INSERT INTO mail_original(id,organization_id,mailbox_id,mail_id,candidate_mail_id,source,ingestion,source_key,copy_key,sha256,size,object_key,metadata,labels,state,created_at)
      SELECT 'original-'||id,organization_id,mailbox_id,id,id,'inbound','inbound',id,id,printf('%064d',0),1,'originals/'||id,'{}','[]','ready',0 FROM mail WHERE organization_id = ?`)
      .bind(t.box.organizationId)
      .run();
    await t.env.DB.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<1000)
      INSERT INTO mail_original(id,organization_id,mailbox_id,candidate_mail_id,source,ingestion,source_key,copy_key,sha256,size,object_key,metadata,labels,state,created_at)
      SELECT 'held-'||v,?,?,'held-'||v,'inbound','import','held-'||v,'held-'||v,printf('%064d',0),1,'originals/held-'||v,'{}','[]','pending',0 FROM n`)
      .bind(t.box.organizationId, t.box.id)
      .run();
    await t.env.DB.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<3)
      INSERT INTO mail_original(id,organization_id,mailbox_id,candidate_mail_id,source,ingestion,source_key,copy_key,sha256,size,object_key,metadata,labels,state,created_at)
      SELECT 'eligible-'||v,?,?,'eligible-'||v,'inbound','inbound','eligible-'||v,'eligible-'||v,printf('%064d',0),1,'originals/eligible-'||v,'{}','[]','pending',1 FROM n`)
      .bind(t.box.organizationId, t.box.id)
      .run();
    const query = t.db
      .select()
      .from(mailOriginal)
      .where(
        and(
          eq(mailOriginal.ingestion, "inbound"),
          lt(mailOriginal.createdAt, 1000),
          sql`${mailOriginal.mailId} IS NULL`,
          sql`NOT EXISTS (SELECT 1 FROM ${mail} WHERE ${mail.id} = ${mailOriginal.candidateMailId} AND ${mail.organizationId} = ${mailOriginal.organizationId})`,
        ),
      )
      .limit(50)
      .toSQL();
    for (const analyzed of [false, true]) {
      if (analyzed) await t.env.DB.prepare("ANALYZE").run();
      const plan = await t.env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .bind(...query.params)
        .all<{ detail: string }>();
      assert.ok(
        plan.results.some(
          (row) => row.detail.includes("original_lifecycle") && row.detail.includes("mail_id=?"),
        ),
        "The bound query must constrain ingestion and null mail identity in its cleanup index.",
      );
      const result = await t.env.DB.prepare(query.sql)
        .bind(...query.params)
        .all<{ id: string }>();
      assert.deepEqual(result.results.map((row) => row.id).sort(), [
        "eligible-1",
        "eligible-2",
        "eligible-3",
      ]);
      assert.ok(
        result.meta.rows_read < 50,
        `Cleanup read ${result.meta.rows_read} rows for three eligible originals.`,
      );
    }
    assert.equal(await sweepInboundOriginals(t.env), 3);
    const retained = await t.env.DB.prepare(
      "SELECT ingestion, count(*) AS count FROM mail_original GROUP BY ingestion ORDER BY ingestion",
    ).all<{ ingestion: string; count: number }>();
    assert.deepEqual(retained.results, [
      { ingestion: "import", count: 1000 },
      { ingestion: "inbound", count: 1000 },
    ]);
    assert.equal(
      (await t.env.DB.prepare("SELECT count(*) AS count FROM mail").first<{ count: number }>())!
        .count,
      1000,
    );
  } finally {
    await t.dispose();
  }
});
