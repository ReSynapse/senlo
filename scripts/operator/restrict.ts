/**
 * Operator suspension and sending stop under release authority (ADR 0154).
 *
 *   npm run operator -- lookup --env production --email --reason "ticket 12: abuse report"
 *     (the address is read from stdin or a prompt, never from the command line)
 *   npm run operator -- suspend-account --env production --user <id> --reason "ticket 12: phishing"
 *   npm run operator -- lift-account    --env production --user <id> --reason "ticket 12: cleared"
 *   npm run operator -- stop-sending    --env production --workspace <id> --reason "..."
 *   npm run operator -- resume-sending  --env production --workspace <id> --reason "..."
 *   npm run operator -- history         --env production --user <id> | --workspace <id> --reason "..."
 *
 * Development targets local state (SENLO_LOCAL_STATE_DIR); production uses
 * `cf d1 query --batch` (add --dry-run to validate first); production also needs
 * --confirm-production.
 * Values are bound parameters. Output names IDs only. Every command, including
 * lookups and history reads, appends to the operator audit (scripts/operator/audit.ts).
 */
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { appendOperatorAudit, operatorActor } from "./audit.ts";
import { executeD1 } from "./d1.ts";
import {
  history,
  lookupStatement,
  operatorReason,
  operatorStatements,
  type OperatorStatement,
} from "../../src/worker/operator-restrictions.ts";

const CHANGES = ["suspend-account", "lift-account", "stop-sending", "resume-sending"] as const;
type Change = (typeof CHANGES)[number];

/** Builds the batch. A lookup's address comes from `lookupValue` (stdin or a
 * prompt), so it never appears in argv, shell history or the process list. */
export function plan(
  argv: string[],
  now = Date.now(),
  id: string = crypto.randomUUID(),
  lookupValue?: string,
) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      env: { type: "string" },
      user: { type: "string" },
      workspace: { type: "string" },
      reason: { type: "string" },
      email: { type: "boolean", default: false },
      address: { type: "boolean", default: false },
      "confirm-production": { type: "boolean", default: false },
    },
  });
  const [command, ...extra] = positionals;
  if (extra.length)
    throw new Error(
      "Unexpected argument. Lookup reads the address from stdin or a prompt; keep it off the command line.",
    );
  const environment = values.env;
  if (!environment || !["development", "production"].includes(environment))
    throw new Error("Choose --env development or production.");
  if (environment === "production" && !values["confirm-production"])
    throw new Error("Production needs --confirm-production. Follow docs/release.md first.");
  if (!["lookup", "history", ...CHANGES].includes(command ?? ""))
    throw new Error(
      `Unknown command. Use lookup, history, ${CHANGES.join(", ")} (see docs/support-and-abuse.md).`,
    );
  let statements: OperatorStatement[];
  let subjectIds: string[] = [];
  // Every command, reads included, names its ticket in the audit.
  const reason = operatorReason(values.reason);
  if (command === "lookup") {
    if (values.email === values.address)
      throw new Error("Look up by --email (account) or --address (mailbox).");
    if (lookupValue === undefined)
      return { command, environment, statements: [], subjectIds, reason, lookup: true as const };
    statements = [
      lookupStatement(values.email ? { email: lookupValue } : { address: lookupValue }),
    ];
  } else if (command === "history") {
    const subject = values.user ?? values.workspace;
    if (!subject) throw new Error("Give --user or --workspace.");
    statements = [history(subject)];
    subjectIds = [subject];
  } else {
    const change = command as Change;
    const account = change.endsWith("account");
    const subject = account ? values.user : values.workspace;
    statements = operatorStatements(change, { subjectId: subject, reason, now, id });
    subjectIds = [subject!];
  }
  return { command: command!, environment, statements, subjectIds, reason, lookup: false as const };
}

/** One line from stdin, or a prompt on a terminal. The value stays in memory. */
async function readLookupValue() {
  if (process.stdin.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return (await prompt.question("Address to look up: ")).trim();
    } finally {
      prompt.close();
    }
  }
  let text = "";
  for await (const chunk of process.stdin) text += String(chunk);
  return (text.split("\n")[0] ?? "").trim();
}

/** IDs a lookup returned, for the audit. Addresses are never selected. */
function returnedIds(rows: Record<string, unknown>[]) {
  const ids = new Set<string>();
  for (const row of rows)
    for (const key of ["user_id", "organization_id", "mailbox_id"])
      if (typeof row[key] === "string") ids.add(row[key]);
  return [...ids];
}

const execute = executeD1;

async function main() {
  const argv = process.argv.slice(2).filter((arg) => arg !== "--dry-run"),
    dryRun = process.argv.includes("--dry-run"),
    now = Date.now(),
    id = crypto.randomUUID();
  let planned = plan(argv, now, id);
  if (planned.lookup) {
    const value = await readLookupValue();
    if (!value) throw new Error("No address given. Nothing was looked up.");
    planned = plan(argv, now, id, value);
  }
  const { command, environment, statements, reason } = planned;
  const audit = {
    id,
    actor: operatorActor(),
    command,
    environment,
    dryRun,
    reason,
  };
  // Recorded before running, so an interrupted command still leaves a line.
  appendOperatorAudit({
    ...audit,
    at: new Date(now).toISOString(),
    phase: "started",
    subjectIds: planned.subjectIds,
  });
  let results: Record<string, unknown>[][];
  try {
    results = await execute(environment, statements, dryRun);
  } catch (error) {
    appendOperatorAudit({
      ...audit,
      at: new Date().toISOString(),
      phase: "failed",
      subjectIds: planned.subjectIds,
    });
    throw error;
  }
  const rows = results.at(-1) ?? [];
  appendOperatorAudit({
    ...audit,
    at: new Date().toISOString(),
    phase: "finished",
    subjectIds: command === "lookup" ? returnedIds(rows) : planned.subjectIds,
    rows: rows.length,
  });
  if (!dryRun && command !== "lookup" && command !== "history" && !rows.length) {
    process.stderr.write("No matching account or workspace. Nothing changed.\n");
    process.exitCode = 1;
    return;
  }
  // The last statement reads the subject's audit rows; lookups return IDs only.
  process.stdout.write(
    `${command} on ${environment}${dryRun ? " (dry run)" : ""}:\n${JSON.stringify(rows, null, 2)}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
