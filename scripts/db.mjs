// Database tasks for every environment. Migrations are the SQL files drizzle-kit
// writes to drizzle/; `cf d1 migrations apply` records them in d1_migrations.
//
//   npm run db:migrate                       local (.cloudflare/state, what `npm run dev` uses)
//   npm run db:migrate -- --env production --confirm-production
//   npm run db:status [-- --env production]  list pending migrations
//   npm run db:reset                         delete local data, then migrate (local only)
//   npm run db:drift                         fail if the schema has changes with no migration
import { spawnSync } from "node:child_process";
import { cpSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { jsonCommand } from "./json-command.mjs";

const PERSIST_TO = process.env.SENLO_LOCAL_STATE_DIR ?? ".cloudflare/state";
const MIGRATIONS_DIR = "drizzle";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    env: { type: "string", default: "development" },
    "confirm-production": { type: "boolean", default: false },
  },
});
const [task] = positionals;
const environment = values.env;
const product = JSON.parse(readFileSync("product.json", "utf8"));
const settings = product.environments[environment];
if (!settings) fail(`Unknown environment "${environment}".`);
const local = environment === "development";

function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * Runs `cf` and resolves with its JSON stdout. cf@1.0.0-beta.12 still never
 * exits from `d1 migrations apply --local` when nothing is pending, so once the
 * JSON is complete the process group is stopped. See
 * docs/decisions/0003-local-d1-migrations.md.
 */
function runCf(args) {
  const cli = fileURLToPath(new URL("./bin/cf", import.meta.resolve("cf/package.json")));
  return jsonCommand(process.execPath, [cli, ...args]);
}

function databaseArgs() {
  const id = settings.d1DatabaseId;
  if (!id) fail(`Set environments.${environment}.d1DatabaseId in product.json (docs/database.md).`);
  const args = [id, "--dir", MIGRATIONS_DIR];
  return local ? [...args, "--local", "--persist-to", PERSIST_TO] : args;
}

const names = (rows) => rows.map((row) => row.Name ?? row.name);

async function migrate() {
  if (environment === "production" && !values["confirm-production"]) {
    fail("Production migrations need --confirm-production. Follow docs/release.md first.");
  }
  const rows = await runCf(["d1", "migrations", "apply", ...databaseArgs()]);
  // cf >= beta.12 reports a status per migration; anything but ✅ is a failure.
  const failed = rows.filter((row) => row.status !== undefined && row.status !== "✅");
  if (failed.length) fail(`Migration failed on ${environment}: ${JSON.stringify(failed)}`);
  const applied = names(rows);
  console.log(
    applied.length
      ? `Applied to ${environment}: ${applied.join(", ")}`
      : `${environment} is up to date.`,
  );
}

function drift() {
  // Generate into a scratch copy: if drizzle-kit writes a new file, the schema
  // changed without a committed migration. drizzle-kit only accepts a relative
  // --out, so the copy lives under the ignored .cloudflare/ directory.
  const scratch = `.cloudflare/drizzle-drift-${process.pid}`;
  let problem = null;
  try {
    cpSync(MIGRATIONS_DIR, scratch, { recursive: true });
    const before = readdirSync(scratch).length;
    // drizzle-kit refuses --config together with --out, so this mirrors drizzle.config.ts.
    const result = spawnSync(
      "npx",
      [
        "--no-install",
        "drizzle-kit",
        "generate",
        "--dialect",
        "sqlite",
        "--casing",
        "snake_case",
        "--schema",
        "./src/worker/db/schema/index.ts",
        "--out",
        scratch,
      ],
      { encoding: "utf8", env: { ...process.env, NPM_CONFIG_LOGLEVEL: "error" } },
    );
    const output = `${result.stdout}${result.stderr}`;
    if (readdirSync(scratch).length !== before) {
      problem = "Schema changed without a migration. Run `npm run db:generate -- --name <change>`.";
    } else if (!output.includes("No schema changes")) {
      // drizzle-kit can exit 0 after an error, so only its explicit verdict passes.
      problem = `Could not check for drift:\n${output}`;
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (problem) fail(problem);
  console.log("Schema and migrations agree.");
}

switch (task) {
  case "migrate":
    await migrate();
    break;
  case "status": {
    const pending = names(await runCf(["d1", "migrations", "list", ...databaseArgs()]));
    console.log(
      pending.length
        ? `Pending on ${environment}: ${pending.join(", ")}`
        : "No pending migrations.",
    );
    break;
  }
  case "reset":
    if (!local) fail("reset only deletes local development data.");
    rmSync(`${PERSIST_TO}/v3/d1`, { recursive: true, force: true });
    console.log("Deleted local D1 data.");
    await migrate();
    break;
  case "drift":
    drift();
    break;
  default:
    fail("Usage: node scripts/db.mjs <migrate|status|reset|drift> [--env <environment>]");
}
