import { readFileSync } from "node:fs";
import type { D1Statement } from "../operator/d1.ts";

type Query = (statements: D1Statement[]) => Promise<Record<string, unknown>[][]>;

/** Reuse the reviewed pristine-database guard. Never replace a generation,
 * including after a lost response. Readback returns counts and booleans. */
export async function initializeEnvironment(generation: string, query: Query) {
  function statement(name: string) {
    const file = new URL(
      "../../docs/operations/first-environment/" + name + ".template.json",
      import.meta.url,
    );
    const [template] = JSON.parse(readFileSync(file, "utf8"));
    return { sql: template.sql, params: [generation] };
  }
  async function state() {
    const result = await query([statement("private-probe")]);
    const row = result[0]?.[0];
    if (row?.expectedTables === 1 && row.environmentRows === 1 && row.generationMatches === 1)
      return "bound";
    if (
      row?.expectedTables === 1 &&
      row.environmentRows === 0 &&
      row.pristine === 1 &&
      row.remainingApplicationEmpty === 1
    )
      return "empty";
    throw new Error(
      "D1 is not pristine or belongs to a different installation. Check your original backup and keys.",
    );
  }
  if ((await state()) === "bound") return;
  await query([statement("private-batch")]);
  if ((await state()) !== "bound") throw new Error("D1 initialization was not confirmed.");
}
