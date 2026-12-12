/**
 * Restore replay, reconcile and audit after a D1 Time Travel restore (ADR 0157,
 * ADR 0158). Run in recovery mode, in this order, under release authority:
 *
 *   npm run restore -- outbox    --env production --journal <dir>
 *   npm run restore -- replay    --env production --journal <dir> --since <restore time>
 *   npm run restore -- reconcile --env production
 *   npm run restore -- audit     --env development [--state <dir>] [--strict]
 *
 * `outbox` saves erasure rows not yet copied to the journal bucket into the
 * journal directory (run it before the restore while D1 is readable). `replay`
 * re-applies every journal entry committed at or after the restore time.
 * `reconcile` marks outbound work in flight at the restore point unknown and
 * revokes every session and agent token. Add --dry-run to print the plan and
 * counts without writing. Production also needs `serviceMode: "recovery"` in
 * product.json and --confirm-production.
 * `audit` is read-only: every file a ready attachment or original references
 * exists, has its recorded size and hash, and opens with MAIL_OBJECT_KEY. It
 * reads local state only; a hosted environment is audited by capturing it and
 * restoring locally (`npm run backup:hosted -- restore-local`, ADR 0167).
 * The journal directory mirrors the bucket: <dir>/v1/<day>/<ms>-<id>.json.
 * Output names counts and kinds only; record the run in docs/runs/.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { executeD1 } from "./d1.ts";
import { journalBody, journalKey, outboxEntry } from "../../src/worker/erasure-journal.ts";
import {
  entriesSince,
  parseJournalEntry,
  reconcileStatements,
  RECONCILE_CENSUS,
  replayStatements,
  type ReplayStatement,
} from "../../src/worker/restore-replay.ts";
import { auditRestoredFiles } from "../../src/worker/restore-audit.ts";
import type { ErasureEntry } from "../../src/worker/erasure-journal.ts";

const COMMANDS = ["outbox", "replay", "reconcile"] as const;
type Command = (typeof COMMANDS)[number];
/** Statements per D1 batch; one entry's statements always share a batch. */
const BATCH = 100;

function restoreTime(value: string | undefined) {
  if (!value) throw new Error("Give --since: the restore time (ISO 8601 or epoch milliseconds).");
  const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isSafeInteger(time) || time <= 0) throw new Error("--since is not a valid time.");
  return time;
}

/** Reads every journal object under <dir>/v1, refusing anything unexpected. */
export function readJournal(directory: string) {
  const root = join(directory, "v1");
  if (!existsSync(root)) return [];
  return (readdirSync(root, { recursive: true }) as string[])
    .filter((path) => path.endsWith(".json"))
    .sort()
    .map((path) => {
      const key = relative(directory, join(root, path)).split(sep).join("/");
      return parseJournalEntry(key, readFileSync(join(root, path), "utf8"));
    });
}

/** Groups statements into batches without splitting one entry. */
export function batches(groups: ReplayStatement[][]) {
  const out: ReplayStatement[][] = [];
  let current: ReplayStatement[] = [];
  for (const group of groups) {
    if (current.length && current.length + group.length > BATCH) {
      out.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length) out.push(current);
  return out;
}

export function plan(argv: string[], now = Date.now()) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      env: { type: "string" },
      journal: { type: "string" },
      since: { type: "string" },
      "confirm-production": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const [command] = positionals;
  if (!(COMMANDS as readonly string[]).includes(command ?? ""))
    throw new Error(
      `Unknown command. Use ${[...COMMANDS, "audit"].join(", ")} (see docs/operations/hosted-backups.md).`,
    );
  const environment = values.env;
  if (!environment || !["development", "production"].includes(environment))
    throw new Error("Choose --env development or production.");
  if (environment === "production" && !values["confirm-production"])
    throw new Error("Production needs --confirm-production. Follow docs/release.md first.");
  const dryRun = values["dry-run"];
  if (environment !== "development" && command !== "outbox" && !dryRun) {
    const product = JSON.parse(readFileSync("product.json", "utf8")) as {
      environments: Record<string, { serviceMode?: string }>;
    };
    if (product.environments[environment]?.serviceMode !== "recovery")
      throw new Error(
        `Set environments.${environment}.serviceMode to "recovery" and deploy it before replaying or reconciling.`,
      );
  }
  if (command !== "reconcile" && !values.journal) throw new Error("Give --journal <dir>.");
  let entries: ErasureEntry[] = [];
  let statements: ReplayStatement[][] = [];
  if (command === "replay") {
    entries = entriesSince(readJournal(values.journal!), restoreTime(values.since));
    statements = batches(entries.map((entry) => replayStatements(entry, now)));
  } else if (command === "reconcile") statements = [reconcileStatements(now)];
  return {
    command: command as Command,
    environment,
    dryRun,
    journal: values.journal,
    entries,
    statements,
  };
}

/** Saves outbox rows as journal files; an existing different file is refused. */
export function saveOutbox(directory: string, rows: Record<string, unknown>[]) {
  let saved = 0;
  for (const row of rows) {
    const entry = outboxEntry(row as never),
      key = journalKey(entry),
      body = journalBody(entry);
    parseJournalEntry(key, body);
    const path = join(directory, ...key.split("/"));
    if (existsSync(path)) {
      if (readFileSync(path, "utf8") !== body)
        throw new Error("A journal file differs from its outbox row; nothing was overwritten.");
      continue;
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, body, { mode: 0o600, flag: "wx" });
    saved++;
  }
  return saved;
}

const count = (entries: ErasureEntry[]) =>
  Object.fromEntries(
    [...new Set(entries.map((entry) => entry.kind))].map((kind) => [
      kind,
      entries.filter((entry) => entry.kind === kind).length,
    ]),
  );

/** Plans the read-only audit. Hosted environments are refused: the hosted path
 * is a read-only capture restored locally, which audits every file (ADR 0167). */
export function auditPlan(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      env: { type: "string" },
      state: { type: "string" },
      strict: { type: "boolean", default: false },
    },
  });
  if (values.env !== "development")
    throw new Error(
      values.env === "production"
        ? "Audit a hosted environment by capturing it and restoring locally: npm run backup:hosted -- capture, then restore-local (ADR 0167)."
        : "Choose --env development.",
    );
  const product = JSON.parse(readFileSync("product.json", "utf8")) as {
    name: string;
    environments: { development: { d1DatabaseId: string } };
  };
  const persistence = join(resolve(values.state ?? ".cloudflare/state"), "v3");
  if (!existsSync(join(persistence, "d1", "miniflare-D1DatabaseObject")))
    throw new Error("Choose migrated local state (npm run db:migrate) with --state <dir>.");
  return {
    persistence,
    strict: values.strict,
    database: product.environments.development.d1DatabaseId,
    bucket: `${product.name}-attachments-development`,
  };
}

async function audit(argv: string[]) {
  const planned = auditPlan(argv);
  const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
  // Only the simulator's storage: no application Worker, secrets or network.
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default {fetch(){return new Response(null,{status:503})}}",
      d1Databases: { DB: planned.database },
      r2Buckets: { MAIL_FILES: planned.bucket },
      resourcePersistencePath: planned.persistence,
      outboundService: () => new Response(null, { status: 503 }),
    }),
  );
  try {
    const result = await auditRestoredFiles(
      (await mf.getD1Database("DB")) as unknown as D1Database,
      (await mf.getR2Bucket("MAIL_FILES")) as unknown as R2Bucket,
      { ring: process.env.MAIL_OBJECT_KEY, strict: planned.strict },
    );
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.failed) {
      process.stderr.write("Audit failed: stop and do not go live.\n");
      process.exitCode = 1;
    }
  } finally {
    await mf.dispose();
  }
}

async function main() {
  if (process.argv[2] === "audit") return audit(process.argv.slice(2));
  const planned = plan(process.argv.slice(2));
  const { command, environment, dryRun } = planned;
  const label = `${command} on ${environment}${dryRun ? " (dry run)" : ""}`;
  if (command === "outbox") {
    const [rows] = await executeD1(
      environment,
      [
        {
          sql: "SELECT * FROM erasure_outbox ORDER BY committed_at,id",
          params: [],
        },
      ],
      false,
    );
    const saved = dryRun ? 0 : saveOutbox(planned.journal!, rows ?? []);
    process.stdout.write(`${label}: ${rows?.length ?? 0} outbox rows, ${saved} saved.\n`);
    return;
  }
  if (command === "reconcile") {
    const [census] = await executeD1(environment, [RECONCILE_CENSUS], false);
    process.stdout.write(`${label}: before ${JSON.stringify(census?.[0] ?? {})}\n`);
  } else
    process.stdout.write(
      `${label}: ${planned.entries.length} entries ${JSON.stringify(count(planned.entries))} in ${planned.statements.length} batches.\n`,
    );
  if (dryRun) return;
  for (const batch of planned.statements) await executeD1(environment, batch, false);
  process.stdout.write(`${label}: applied.\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
