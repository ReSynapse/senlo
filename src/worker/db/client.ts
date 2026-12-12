import { createTableRelationsHelpers, extractTablesRelationalConfig } from "drizzle-orm";
import { DrizzleD1Database, type drizzle } from "drizzle-orm/d1";
import { SQLiteD1Session } from "drizzle-orm/d1/session";
import { SQLiteAsyncDialect } from "drizzle-orm/sqlite-core";
import * as schema from "./schema/index.ts";

export type Database = ReturnType<typeof drizzle<typeof schema, D1Database>>;

// `drizzle(d1, { schema })` walks every table's relations on each call, and the
// Worker builds a database per request. The relational config only depends on
// the schema, so it is computed once per isolate.
let relational:
  | {
      fullSchema: typeof schema;
      schema: ReturnType<typeof extractTablesRelationalConfig>["tables"];
      tableNamesMap: Record<string, string>;
    }
  | undefined;

/** The same database `drizzle(d1, { schema })` returns, without recomputing relations. */
export function createDb(d1: D1Database): Database {
  if (!relational) {
    const config = extractTablesRelationalConfig(schema, createTableRelationsHelpers);
    relational = { fullSchema: schema, schema: config.tables, tableNamesMap: config.tableNamesMap };
  }
  const dialect = new SQLiteAsyncDialect();
  const session = new SQLiteD1Session(d1, dialect, relational, {});
  const db = new DrizzleD1Database("async", dialect, session, relational) as Database;
  db.$client = d1;
  return db;
}

export { schema };
