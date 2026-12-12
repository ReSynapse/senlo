import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonCommand } from "../json-command.mjs";
import { runPrivateLocalSql } from "../account-security/local-sql.ts";

export interface D1Statement {
  sql: string;
  params: (string | number | null)[];
}

/**
 * Runs one atomic batch on an environment's D1 and returns each statement's
 * rows. Development uses local state (SENLO_LOCAL_STATE_DIR);
 * production uses `cf d1 query --batch @file` against `product.json`. Bound
 * values (a looked-up address, say) go in a private temporary file that is
 * removed afterwards, never on the `cf` command line or process list. Errors
 * never echo SQL or values.
 */
export async function executeD1(environment: string, statements: D1Statement[], dryRun: boolean) {
  if (environment === "development") {
    if (dryRun) return [];
    // The local runner flattens rows across statements. Callers that read
    // put their one read last, so the rows are that statement's rows.
    const rows = await runPrivateLocalSql(
      process.env.SENLO_LOCAL_STATE_DIR ?? ".cloudflare/state",
      statements,
    ).catch(() => {
      throw new Error("Local D1 batch failed; SQL and values withheld.");
    });
    return [rows];
  }
  const product = JSON.parse(readFileSync("product.json", "utf8")) as {
    environments: Record<string, { d1DatabaseId: string }>;
  };
  const database = product.environments[environment]?.d1DatabaseId;
  if (!database) throw new Error(`Set environments.${environment}.d1DatabaseId in product.json.`);
  const output = await withBatchFile(statements, (file) =>
    jsonCommand("npx", [
      "--no-install",
      "cf",
      "d1",
      "query",
      database,
      "--batch",
      `@${file}`,
      ...(dryRun ? ["--dry-run"] : []),
    ]),
  ).catch(() => {
    throw new Error(`cf d1 query failed on ${environment}; SQL and values withheld.`);
  });
  const batches = (Array.isArray(output) ? output : [output]) as { results?: unknown[] }[];
  return batches.map((batch) => (batch.results ?? []) as Record<string, unknown>[]);
}

/** Writes the batch to an owner-only file in a fresh private directory for the
 * duration of `use`, then deletes it. */
export async function withBatchFile<T>(
  statements: D1Statement[],
  use: (file: string) => Promise<T>,
) {
  const directory = mkdtempSync(join(tmpdir(), "senlo-d1-"));
  const file = join(directory, "batch.json");
  try {
    writeFileSync(file, JSON.stringify(statements), { mode: 0o600, flag: "wx" });
    return await use(file);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
