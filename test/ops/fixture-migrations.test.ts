import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { createTestD1 } from "../support/d1.ts";
import { ownTestFixture } from "../support/fixture-owner.ts";
import { MAIL_SEARCH_TABLES } from "../../src/worker/db/schema/mail-search-policy.ts";

// The derived FTS5 index follows mail rows; its shadow tables are not application rows.
const derived = new Set<string>(MAIL_SEARCH_TABLES);

test("fresh combined migrations preserve the former per-file actual D1 schema and every application row", async () => {
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response(null); } }",
      d1Databases: { DB: "00000000-0000-4000-8000-00000000test" },
    }),
  );
  const owner = ownTestFixture(runtime);
  let combined: Awaited<ReturnType<typeof createTestD1>> | undefined;
  try {
    const reference = (await runtime.getD1Database("DB")) as unknown as D1Database;
    const directory = new URL("../../drizzle/", import.meta.url);
    for (const file of readdirSync(directory)
      .filter((name) => name.endsWith(".sql"))
      .sort()) {
      const statements = readFileSync(new URL(file, directory), "utf8")
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter(Boolean);
      await reference.batch(statements.map((statement) => reference.prepare(statement)));
    }
    combined = await createTestD1();
    const schema = "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name";
    const expected = await reference.prepare(schema).all<{ type: string; name: string }>();
    assert.deepEqual((await combined.db.prepare(schema).all()).results, expected.results);
    const tables = expected.results.filter(
      (row) =>
        row.type === "table" &&
        !["_cf_METADATA", "sqlite_sequence"].includes(row.name) &&
        !derived.has(row.name),
    );
    assert.equal(tables.length, 91);
    for (const table of tables) {
      const quoted = `"${table.name.replaceAll('"', '""')}"`;
      const query = `SELECT _rowid_,* FROM ${quoted} ORDER BY _rowid_`;
      assert.deepEqual(
        await combined.db.prepare(query).raw(),
        await reference.prepare(query).raw(),
        table.name,
      );
    }
  } finally {
    await Promise.all([combined?.dispose(), owner.dispose()]);
  }
});

const SCHEMA = "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name";

async function contents(fixture: Awaited<ReturnType<typeof createTestD1>>) {
  const tables = (
    await fixture.db
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT IN ('_cf_METADATA','sqlite_sequence')",
      )
      .all<{ name: string }>()
  ).results;
  let rows = 0;
  for (const { name } of tables.filter((table) => !derived.has(table.name)))
    rows += (await fixture.db
      .prepare(`SELECT count(*) AS n FROM "${name}"`)
      .first<{ n: number }>())!.n;
  return {
    schema: (await fixture.db.prepare(SCHEMA).all()).results,
    rows,
    objects: (await fixture.filesBucket.list()).objects.length,
  };
}

test("a reused fixture runtime is empty, keeps the migrated schema and revokes old handles", async () => {
  const first = await createTestD1();
  const pristine = await contents(first);
  assert.equal(pristine.rows, 0);
  assert.equal(pristine.objects, 0);
  await first.db.batch([
    first.db.prepare("PRAGMA defer_foreign_keys = true"),
    first.db.prepare(
      "INSERT INTO user (id,name,email,email_verified,created_at,updated_at) VALUES ('u','U','u@example.com',1,0,0)",
    ),
    first.db.prepare("INSERT INTO organization (id,name,slug,created_at) VALUES ('o','O','o',0)"),
  ]);
  await first.filesBucket.put("left/behind", "bytes");
  await first.dispose();
  await assert.rejects(first.db.prepare("SELECT 1").first(), /used after dispose/);
  assert.throws(() => first.filesBucket.list(), /used after dispose/);

  const second = await createTestD1();
  try {
    assert.deepEqual(await contents(second), pristine);
  } finally {
    await second.dispose();
  }

  const changed = await createTestD1();
  await changed.db.prepare("DROP INDEX mail_inbound_message").run();
  await changed.db.prepare("CREATE TABLE stray (id TEXT)").run();
  await changed.dispose();
  const fresh = await createTestD1();
  try {
    assert.deepEqual(await contents(fresh), pristine);
  } finally {
    await fresh.dispose();
  }
});
