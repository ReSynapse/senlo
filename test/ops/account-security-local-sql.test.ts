import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  initializeLocalAccountSecurity,
  runPrivateLocalSql,
} from "../../scripts/account-security/local-sql.ts";
const require = createRequire(resolve("package.json"));
const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = require("miniflare");

test("private local transport shares persisted D1 and atomically refuses generation replacement", async () => {
  const state = await mkdtemp(join(tmpdir(), "senlo-local-sql-test-"));
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {fetch(){return new Response(null,{status:503})}}",
      d1Databases: { DB: "00000000-0000-4000-8000-000000000000" },
      resourcePersistencePath: join(state, "v3"),
      log: new Log(LogLevel.NONE),
      outboundService: () => new Response(null, { status: 503 }),
    }),
  );
  try {
    const db = await mf.getD1Database("DB");
    await db.batch([
      db.prepare(
        "CREATE TABLE account_security_environment(id TEXT PRIMARY KEY NOT NULL,generation TEXT NOT NULL)",
      ),
      db.prepare(
        "CREATE TABLE fixture_marker(id INTEGER PRIMARY KEY NOT NULL,label TEXT NOT NULL)",
      ),
    ]);
  } finally {
    await mf.dispose();
  }
  try {
    await initializeLocalAccountSecurity(state);
    await initializeLocalAccountSecurity(state);
    await assert.rejects(
      runPrivateLocalSql(state, [
        { sql: "INSERT INTO fixture_marker(id,label) VALUES(1,?)", params: ["synthetic marker"] },
        {
          sql: "INSERT INTO account_security_environment(id,generation) VALUES('primary',?) ON CONFLICT(id) DO UPDATE SET generation=CASE WHEN generation=excluded.generation THEN generation ELSE NULL END",
          params: ["different-synthetic-generation"],
        },
      ]),
      { message: "Local account-security fixture failed; SQL and results withheld." },
    );
    const rows = await runPrivateLocalSql(state, [
      {
        sql: "SELECT (SELECT count(*) FROM fixture_marker)=0 AS rolled_back, (SELECT generation FROM account_security_environment WHERE id='primary')=? AS unchanged",
        params: ["local-development-v1"],
      },
    ]);
    assert.deepEqual(rows, [{ rolled_back: 1, unchanged: 1 }]);
    await runPrivateLocalSql(state, [
      {
        sql: "INSERT INTO fixture_marker(id,label) VALUES(2,?)",
        params: ["\uFEFFsynthetic 🙂\u0000label"],
      },
    ]);
    const read = await runPrivateLocalSql(state, [
      {
        sql: "SELECT label=? AS exact FROM fixture_marker WHERE id=2",
        params: ["\uFEFFsynthetic 🙂\u0000label"],
      },
    ]);
    assert.deepEqual(read, [{ exact: 1 }]);
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("a missing persistence path is refused without constructing a new D1", async () => {
  const home = await mkdtemp(join(tmpdir(), "senlo-local-sql-missing-"));
  try {
    const missing = join(home, "missing");
    await assert.rejects(runPrivateLocalSql(missing, [{ sql: "SELECT 1" }]));
    await assert.rejects(stat(missing), { code: "ENOENT" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
