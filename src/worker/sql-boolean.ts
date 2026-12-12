import { sql, type SQL } from "drizzle-orm";

/** Preserve every predicate while bounding parser depth for composed D1 guards. */
export function allOf(clauses: readonly SQL[]): SQL {
  if (!clauses.length) return sql`1`;
  if (clauses.length === 1) return clauses[0]!;
  const middle = Math.floor(clauses.length / 2);
  return sql`(${allOf(clauses.slice(0, middle))} AND ${allOf(clauses.slice(middle))})`;
}
