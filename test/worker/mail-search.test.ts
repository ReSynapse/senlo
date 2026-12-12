import { draftExpected } from "../support/draft.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { desc, eq } from "drizzle-orm";
import { createTestApp } from "../support/app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { mail, mailAttachment, mailbox } from "../../src/worker/db/schema/index.ts";
import { mailFilters } from "../../src/worker/mail-service.ts";
import { mailPage } from "../../src/core/contracts/mail.ts";

const at = (minute: number) => `2026-10-28T10:${String(minute).padStart(2, "0")}:00.000Z`;

test("indexed mail search keeps literal, ASCII-case-insensitive owned substring semantics", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("search-owner@example.test", "Search Owner");
    await t.signUp("search-other@example.test", "Search Other");
    const db = createDb(t.env.DB);
    const boxes = await db.select().from(mailbox);
    const box = boxes.find((row) => row.name === "Search Owner")!;
    const foreign = boxes.find((row) => row.name === "Search Other")!;
    const row = (id: string, minute: number, fields: Partial<typeof mail.$inferInsert> = {}) => ({
      id,
      organizationId: box.organizationId,
      mailboxId: box.id,
      from: "sender@example.test",
      to: box.address,
      subject: "Plain subject",
      text: "Plain body",
      receivedAt: at(minute),
      ...fields,
    });
    const rows = [
      row("haystack", 1, { text: "A HayStack with a needle inside" }),
      row("quoted", 2, { subject: 'Say "quoted" OR NEAR(x*) ^-y' }),
      row("unicode", 3, { subject: "ÉCOLE Ünïcode" }),
      row("nul", 4, { text: "before\0after-nul" }),
      row("short", 5, { senderName: "Zq Ab" }),
      row("addressed", 6, { cc: "carol@cc.example", headerTo: ["dana@header.example"] }),
      row("archived", 7, { folder: "trash", text: "needle in the trash" }),
      {
        ...row("foreign", 8, { text: "needle owned elsewhere" }),
        organizationId: foreign.organizationId,
        mailboxId: foreign.id,
      },
    ];
    for (const value of rows) await db.insert(mail).values(value);
    const search = async (params: Record<string, string>) => {
      const response = await t.request(`/api/mail?${new URLSearchParams(params)}`, {
        cookie: owner.cookie,
      });
      assert.equal(response.status, 200);
      return mailPage.parse(await response.json());
    };
    const ids = async (q: string, extra: Record<string, string> = {}) =>
      (await search({ q, ...extra })).messages.map((message) => message.id).sort();

    assert.deepEqual(await ids("NEEDLE"), ["archived", "haystack"]);
    assert.deepEqual(await ids("eedl"), ["archived", "haystack"]);
    assert.deepEqual(await ids("aYsTaC"), ["haystack"]);
    // FTS5 operators, quotes and wildcards are literal text.
    assert.deepEqual(await ids('"quoted" OR NEAR(x*)'), ["quoted"]);
    assert.deepEqual(await ids('y "quoted'), ["quoted"]);
    assert.deepEqual(await ids('"quoted" AND'), []);
    assert.deepEqual(await ids("^-y"), ["quoted"]);
    assert.deepEqual(await ids("quoted OR needle"), []);
    // SQLite lower() folds ASCII only; the index's Unicode folding never widens results.
    assert.deepEqual(await ids("École"), ["unicode"]);
    assert.deepEqual(await ids("école"), []);
    assert.deepEqual(await ids("üNÏCODE"), []);
    assert.deepEqual(await ids("Ünïcode"), ["unicode"]);
    assert.deepEqual(await ids("after-NUL"), ["nul"]);
    assert.deepEqual(await ids("e\0a"), ["nul"]);
    // Fewer than three code points keep the scan.
    assert.deepEqual(await ids("zQ"), ["short"]);
    assert.deepEqual(await ids("q"), ["quoted", "short"]);
    assert.deepEqual(await ids("CAROL@cc"), ["addressed"]);
    assert.deepEqual(await ids("dana@header"), ["addressed"]);
    assert.deepEqual(await ids("needle", { folder: "inbox" }), ["haystack"]);
    assert.deepEqual(await ids("owned elsewhere"), []);
    const summaries = await t.request("/api/agent/mail?q=haystack", { cookie: owner.cookie });
    assert.match(await summaries.text(), /"id":"haystack"/);

    // Candidate queries use mail rowids rather than walking the workspace index.
    const query = db
      .select()
      .from(mail)
      .where(await mailFilters(db, box.organizationId, { q: "needle", folder: "inbox" }))
      .orderBy(desc(mail.receivedAt), desc(mail.id))
      .limit(51)
      .toSQL();
    const plan = await t.env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .bind(...query.params)
      .all<{ detail: string }>();
    assert.ok(
      plan.results.some((step) => step.detail.startsWith("SEARCH mail USING INTEGER PRIMARY KEY")),
      JSON.stringify(plan.results),
    );
  } finally {
    await t.dispose();
  }
});

test("indexed mail search pages with filters, follows edits and deletes, and keeps the scan for common text", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("search-pages@example.test", "Search Pages");
    const db = createDb(t.env.DB);
    const [box] = await db.select().from(mailbox);
    const call = (path: string, method = "GET", body?: unknown) =>
      t.request(path, {
        cookie: owner.cookie,
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const page = async (path: string) => {
      const response = await call(path);
      assert.equal(response.status, 200);
      return mailPage.parse(await response.json());
    };
    // 60 inbox matches and 5 trashed ones; two share a timestamp to exercise the id tiebreak.
    await t.env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 65)
       INSERT INTO mail(id, organization_id, mailbox_id, sender, recipient, subject, body, folder, received_at)
       SELECT printf('paged-%02d', i), ?1, ?2, 'sender@example.test', ?3, 'Quarterly Ledger ' || i, 'body', CASE WHEN i > 60 THEN 'trash' ELSE 'inbox' END,
         printf('2026-10-28T09:%02d:00.000Z', min(i, 59)) FROM n`,
    )
      .bind(box!.organizationId, box!.id, box!.address)
      .run();
    const first = await page("/api/mail?q=ledger&folder=inbox");
    assert.equal(first.messages.length, 50);
    assert.ok(first.nextCursor);
    const second = await page(`/api/mail?q=ledger&folder=inbox&cursor=${first.nextCursor}`);
    assert.equal(second.messages.length, 10);
    assert.equal(second.nextCursor, null);
    const paged = [...first.messages, ...second.messages];
    assert.equal(new Set(paged.map((message) => message.id)).size, 60);
    assert.ok(paged.every((message) => message.folder === "inbox"));
    assert.deepEqual(
      paged.map((message) => message.id),
      [...paged]
        .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.id.localeCompare(a.id))
        .map((message) => message.id),
    );
    assert.equal((await page("/api/mail?q=LEDGER&folder=trash")).messages.length, 5);

    // Application edits re-index the changed fields; unrelated updates keep them.
    const created = await call("/api/mail/drafts", "POST", {
      requestId: crypto.randomUUID(),
      mailboxId: box!.id,
      to: "first@example.test",
      subject: "Original orchid",
      text: "Draft body",
    });
    assert.equal(created.status, 201);
    const { message } = (await created.json()) as { message: { id: string } };
    const found = async (q: string) => (await page(`/api/mail?q=${q}`)).messages.map((m) => m.id);
    assert.deepEqual(await found("orchid"), [message.id]);
    const edited = await call(`/api/mail/drafts/${message.id}`, "PUT", {
      expected: await draftExpected(t, message.id),
      mailboxId: box!.id,
      to: "second@example.test",
      subject: "Revised tulip",
      text: "Draft body",
    });
    assert.equal(edited.status, 200, await edited.clone().text());
    assert.deepEqual(await found("orchid"), []);
    assert.deepEqual(await found("tulip"), [message.id]);
    assert.deepEqual(await found("first%40example"), []);
    assert.deepEqual(await found("second%40example"), [message.id]);
    assert.equal((await call(`/api/mail/${message.id}`, "PATCH", { folder: "trash" })).status, 200);
    assert.deepEqual(await found("tulip"), [message.id]);
    assert.equal((await call(`/api/mail/${message.id}`, "DELETE")).status, 200);
    assert.deepEqual(await found("tulip"), []);
    const indexed = await t.env.DB.prepare(
      "SELECT count(*) AS n FROM mail_search WHERE mail_search MATCH ?",
    )
      .bind('"tulip"')
      .first<{ n: number }>();
    assert.equal(indexed?.n, 0);

    // More candidates than the bound fall back to the ordered scan with identical results.
    await t.env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1001)
       INSERT INTO mail(id, organization_id, mailbox_id, sender, recipient, subject, body, received_at)
       SELECT printf('common-%04d', i), ?1, ?2, 'sender@example.test', ?3, 'Common', 'Shared phrase ' || i, '2026-10-27T00:00:00.000Z' FROM n`,
    )
      .bind(box!.organizationId, box!.id, box!.address)
      .run();
    const common = await page("/api/mail?q=shared%20phrase");
    assert.equal(common.messages.length, 50);
    assert.equal(common.messages[0]!.id, "common-1001");
    assert.equal((await page("/api/mail?q=phrase%20999")).messages[0]!.id, "common-0999");
    // External-content consistency: the index exactly matches current mail rows.
    await t.env.DB.prepare(
      "INSERT INTO mail_search(mail_search, rank) VALUES ('integrity-check', 1)",
    ).run();
    await db.delete(mail).where(eq(mail.mailboxId, box!.id));
    await t.env.DB.prepare(
      "INSERT INTO mail_search(mail_search, rank) VALUES ('integrity-check', 1)",
    ).run();
    assert.deepEqual(await found("ledger"), []);
  } finally {
    await t.dispose();
  }
});

test("the trigram candidate cap counts only this workspace, so common text elsewhere keeps the index", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("search-cap@example.test", "Search Cap");
    await t.signUp("search-crowd@example.test", "Search Crowd");
    const db = createDb(t.env.DB);
    const boxes = await db.select().from(mailbox);
    const own = boxes.find((row) => row.name === "Search Cap")!;
    const crowd = boxes.find((row) => row.name === "Search Crowd")!;
    const insert = (box: typeof own, prefix: string, count: number) =>
      t.env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?4)
         INSERT INTO mail(id, organization_id, mailbox_id, sender, recipient, subject, body, received_at)
         SELECT printf('${prefix}-%04d', i), ?1, ?2, 'sender@example.test', ?3, 'Invoice', 'Monthly invoice ' || i,
           printf('2026-10-27T00:%02d:00.000Z', i % 60) FROM n`,
      )
        .bind(box.organizationId, box.id, box.address, count)
        .run();
    await insert(crowd, "crowd", 1001);
    await insert(own, "own", 3);
    const query = db
      .select()
      .from(mail)
      .where(await mailFilters(db, own.organizationId, { q: "monthly invoice" }))
      .orderBy(desc(mail.receivedAt), desc(mail.id))
      .limit(51)
      .toSQL();
    assert.match(query.sql, /json_each/, "candidates, not the ordered scan");
    const response = await t.request("/api/mail?q=monthly%20invoice", { cookie: owner.cookie });
    assert.equal(response.status, 200);
    assert.deepEqual(
      mailPage
        .parse(await response.json())
        .messages.map((message) => message.id)
        .sort(),
      ["own-0001", "own-0002", "own-0003"],
    );
    // Over the cap within the workspace itself, the ordered scan returns the same results.
    await insert(own, "more", 1001);
    const scan = await mailFilters(db, own.organizationId, { q: "monthly invoice" });
    assert.doesNotMatch(db.select().from(mail).where(scan).toSQL().sql, /json_each/);
  } finally {
    await t.dispose();
  }
});

test("search operators filter owned mail by sender, recipient, subject, files and dates", async () => {
  const t = await createTestApp();
  try {
    const owner = await t.signUp("search-ops@example.test", "Search Ops");
    await t.signUp("search-ops-other@example.test", "Search Ops Other");
    const db = createDb(t.env.DB);
    const boxes = await db.select().from(mailbox);
    const box = boxes.find((row) => row.name === "Search Ops")!;
    const foreign = boxes.find((row) => row.name === "Search Ops Other")!;
    const row = (id: string, day: number, fields: Partial<typeof mail.$inferInsert> = {}) => ({
      id,
      organizationId: box.organizationId,
      mailboxId: box.id,
      from: "someone@example.test",
      to: box.address,
      subject: "Plain subject",
      text: "Plain body mentions Nina Patel",
      receivedAt: `2026-10-${String(day).padStart(2, "0")}T12:00:00.000Z`,
      ...fields,
    });
    for (const value of [
      row("nina", 1, { from: "nina@patel.example", senderName: "Nina Patel" }),
      row("billing", 2, { to: "billing@example.test", subject: "Invoice October" }),
      row("cc", 3, { cc: "Billing Team <billing@example.test>", subject: "Weekly plan" }),
      row("filed", 4, { subject: "Signed contract" }),
      row("inline", 5, { subject: "Logo only" }),
      {
        ...row("foreign", 6, { from: "nina@patel.example", senderName: "Nina Patel" }),
        organizationId: foreign.organizationId,
        mailboxId: foreign.id,
      },
    ])
      await db.insert(mail).values(value);
    const file = (
      mailId: string,
      disposition: "attachment" | "inline",
      orgId = box.organizationId,
    ) =>
      db.insert(mailAttachment).values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        mailId,
        objectKey: `search/${crypto.randomUUID()}`,
        filename: "file.pdf",
        disposition,
        type: "application/pdf",
        size: 3,
        sha256: "0".repeat(64),
        state: "ready",
        createdAt: Date.now(),
      });
    await file("filed", "attachment");
    await file("inline", "inline");
    await file("foreign", "attachment", foreign.organizationId);
    const ids = async (params: Record<string, string>) => {
      const response = await t.request(`/api/mail?${new URLSearchParams(params)}`, {
        cookie: owner.cookie,
      });
      assert.equal(response.status, 200);
      return mailPage
        .parse(await response.json())
        .messages.map((message) => message.id)
        .sort();
    };

    // from: matches the name or address, never the body that mentions it.
    assert.deepEqual(await ids({ from: "nina patel" }), ["nina"]);
    assert.deepEqual(await ids({ from: "PATEL.example" }), ["nina"]);
    assert.deepEqual(await ids({ q: "nina patel" }), ["billing", "cc", "filed", "inline", "nina"]);
    // to: covers the recipient and Cc.
    assert.deepEqual(await ids({ to: "billing@" }), ["billing", "cc"]);
    assert.deepEqual(await ids({ subject: "invoice" }), ["billing"]);
    assert.deepEqual(await ids({ to: "billing", subject: "weekly" }), ["cc"]);
    // Inline images and other workspaces' files do not count.
    assert.deepEqual(await ids({ hasAttachment: "true" }), ["filed"]);
    assert.deepEqual(
      await ids({ after: "2026-10-01T23:59:59.999Z", before: "2026-10-04T00:00:00.000Z" }),
      ["billing", "cc"],
    );
    assert.deepEqual(await ids({ q: "plain", from: "nina", hasAttachment: "true" }), []);
    // Operator values are literal text, like the phrase.
    assert.deepEqual(await ids({ subject: '"Invoice" OR x*' }), []);
    for (const bad of ["from=", "hasAttachment=yes", `subject=${"x".repeat(201)}`]) {
      const response = await t.request(`/api/mail?${bad}`, { cookie: owner.cookie });
      assert.equal(response.status, 422, bad);
    }

    // An operator long enough for the index uses the trigram candidates too.
    const query = db
      .select()
      .from(mail)
      .where(await mailFilters(db, box.organizationId, { from: "nina patel", folder: "inbox" }))
      .toSQL();
    assert.match(query.sql, /json_each/);
  } finally {
    await t.dispose();
  }
});
