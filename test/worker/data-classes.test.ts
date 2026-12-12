import assert from "node:assert/strict";
import { test } from "node:test";
import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import * as schema from "../../src/worker/db/schema/index.ts";
import { atLeast, dataClasses, dataClassOf } from "../../src/worker/db/data-classes.ts";

const tables = new Map(
  Object.values(schema).flatMap((value) => {
    if (!is(value, SQLiteTable)) return [];
    const config = getTableConfig(value);
    return [[config.name, config.columns.map((column) => column.name)] as const];
  }),
);

// A credential name is always P4. An identifier name needs at least P2 unless the
// column is declared explicitly, so a lower class is a reviewed choice (such as
// an `email_verified` flag) rather than a table default.
const SECRET =
  /secret|password|private_key|ciphertext|recovery_codes|^(access_|refresh_|id_)?token$/;
const IDENTIFIER =
  /email|address|ip_address|user_agent|^name$|_name$|^(sender|recipient|cc|bcc|reply_to|header_to|envelope_to|envelope_from)$/;

test("every table and column declares a data class", () => {
  assert.deepEqual(
    [...tables.keys()].filter((name) => !dataClasses[name]).sort(),
    [],
    "tables without a declaration",
  );
  assert.deepEqual(
    Object.keys(dataClasses).filter((name) => !tables.has(name)),
    [],
    "declarations for tables that do not exist",
  );
  for (const [table, entry] of Object.entries(dataClasses))
    for (const column of Object.keys(entry.columns ?? {}))
      assert.ok(tables.get(table)?.includes(column), `${table}.${column} is not a column`);
});

test("credential and identifier names carry at least their class", () => {
  for (const [table, columns] of tables)
    for (const column of columns) {
      const declared = dataClassOf(table, column)!;
      if (SECRET.test(column)) assert.equal(declared, "P4", `${table}.${column}`);
      else if (IDENTIFIER.test(column) && !dataClasses[table]!.columns?.[column])
        assert.ok(atLeast(declared, "P2"), `${table}.${column} is ${declared}`);
    }
});

test("no table is zero-access until a client-encrypted product exists", () => {
  for (const [table, entry] of Object.entries(dataClasses))
    assert.ok(
      entry.default !== "P5" && !Object.values(entry.columns ?? {}).includes("P5"),
      `${table} declares P5 without a zero-access design`,
    );
});
