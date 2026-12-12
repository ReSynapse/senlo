import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type LocalSecurityQuery = { sql: string; params?: (string | number | null)[] };
const ownedGroups = new Set<number>();
let interrupted = false;
function requireUninterrupted() {
  if (interrupted)
    throw new Error("Local account-security fixture interrupted; SQL and results withheld.");
}
function killGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch {
    /* already closed */
  }
}
function groupAlive(pid: number) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    interrupted = true;
    for (const pid of ownedGroups) killGroup(pid, "SIGKILL");
  });
process.once("exit", () => {
  for (const pid of ownedGroups) killGroup(pid, "SIGKILL");
});

// Only the pinned local simulator is loaded. No app Worker/config/credentials,
// HTTP SQL handler, migration bookkeeping, or remote connection is available.
const localWorker = `
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
const require = createRequire(process.argv[2]);
const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = require("miniflare");
const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: "export default {fetch(){return new Response(null,{status:503})}}",
  d1Databases: { DB: "00000000-0000-4000-8000-000000000000" },
  resourcePersistencePath: process.argv[3],
  log: new Log(LogLevel.NONE),
  outboundService: () => new Response(null, { status: 503 }),
}));
let result;
try {
  const db = await mf.getD1Database("DB");
  const schema = await db.prepare("SELECT count(*) AS present FROM sqlite_master WHERE type='table' AND name='account_security_environment'").first();
  if (schema?.present !== 1) throw new Error();
  const queries = JSON.parse(await readFile(process.argv[4], "utf8"));
  result = await db.batch(queries.map(({ sql, params = [] }) => db.prepare(sql).bind(...params)));
} catch { process.exitCode = 1; }
finally { try { await mf.dispose(); } catch { process.exitCode = 1; } }
if (!process.exitCode) process.stdout.write(JSON.stringify(result));
`;

/** Explicit local-only operator transport. Payload/result text is never logged. */
export async function runPrivateLocalSql(
  localStateDir: string,
  queries: LocalSecurityQuery[],
): Promise<Record<string, unknown>[]> {
  requireUninterrupted();
  if (!localStateDir || localStateDir.includes("\0"))
    throw new Error("Choose an explicit local state directory.");
  const state = resolve(localStateDir);
  const product = JSON.parse(await readFile("product.json", "utf8")) as {
    environments: { development: { d1DatabaseId: string } };
  };
  if (product.environments.development.d1DatabaseId !== "00000000-0000-4000-8000-000000000000")
    throw new Error("Account security fixture refuses non-reserved D1.");
  // Vite getPersistenceRoot adds v3; MF getPersistPath adds d1. Refuse an
  // absent namespace. A namespace for another UUID can still create an empty
  // reserved simulator DB before its schema check fails; inventory changes are
  // refused below, never described as a side-effect-free mismatch.
  const persistence = join(state, "v3");
  if (!(await stat(join(persistence, "d1", "miniflare-D1DatabaseObject"))).isDirectory())
    throw new Error("Choose existing migrated local D1 state.");
  const namespace = join(persistence, "d1", "miniflare-D1DatabaseObject");
  const databaseFiles = async () =>
    (await readdir(namespace))
      .filter((name) => name.endsWith(".sqlite") && name !== "metadata.sqlite")
      .sort();
  const beforeFiles = await databaseFiles();
  if (beforeFiles.length === 0) throw new Error("Choose existing migrated local D1 state.");
  const packageFile = resolve("package.json");
  createRequire(packageFile).resolve("miniflare");
  const home = await mkdtemp(join(tmpdir(), "senlo-security-fixture-"));
  const file = join(home, "batch.json");
  const worker = join(home, "local-worker.mjs");
  try {
    await writeFile(file, JSON.stringify(queries), { mode: 0o600 });
    await writeFile(worker, localWorker, { mode: 0o600 });
    const result: unknown = await new Promise((resolveResult, reject) => {
      requireUninterrupted();
      const child = spawn(process.execPath, [worker, packageFile, persistence, file], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
        // No inherited provider/auth credentials or Node injection flags.
        env: Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            ["PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "SystemRoot"].includes(
              key,
            ),
          ),
        ),
      });
      const pid = child.pid;
      if (pid) ownedGroups.add(pid);
      let output = "",
        failed = false;
      const timeout = setTimeout(() => {
        failed = true;
        if (pid) killGroup(pid, "SIGTERM");
      }, 30_000);
      const force = setTimeout(() => {
        failed = true;
        if (pid) killGroup(pid, "SIGKILL");
      }, 32_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (failed) return;
        if (Buffer.byteLength(output) + Buffer.byteLength(chunk) > 1_048_576) {
          failed = true;
          if (pid) killGroup(pid, "SIGTERM");
        } else output += chunk;
      });
      child.once("error", () => {
        failed = true;
      });
      child.once("close", async (code) => {
        clearTimeout(timeout);
        clearTimeout(force);
        if (pid) {
          // Result is not exposed until the simulator disposed AND its exact
          // process group is terminal. A fatal child cannot leave a writer.
          if (groupAlive(pid)) killGroup(pid, "SIGTERM");
          for (let n = 0; n < 20 && groupAlive(pid); n++)
            await new Promise((done) => setTimeout(done, 100));
          if (groupAlive(pid)) killGroup(pid, "SIGKILL");
          for (let n = 0; n < 20 && groupAlive(pid); n++)
            await new Promise((done) => setTimeout(done, 100));
          if (groupAlive(pid)) failed = true;
          else ownedGroups.delete(pid);
        }
        try {
          if (interrupted || failed || code !== 0) throw new Error();
          resolveResult(JSON.parse(output));
        } catch {
          reject(new Error("Local account-security fixture failed; SQL and results withheld."));
        }
      });
    });
    if (JSON.stringify(await databaseFiles()) !== JSON.stringify(beforeFiles))
      throw new Error("Local D1 database inventory changed; fixture refused.");
    requireUninterrupted();
    if (!Array.isArray(result) || result.length !== queries.length)
      throw new Error("Local account-security fixture returned no verified result.");
    const rows: Record<string, unknown>[] = [];
    for (const envelope of result) {
      if (
        !envelope ||
        typeof envelope !== "object" ||
        envelope.success !== true ||
        !Array.isArray(envelope.results)
      )
        throw new Error("Local account-security fixture returned no verified result.");
      for (const row of envelope.results) {
        if (!row || typeof row !== "object" || Array.isArray(row))
          throw new Error("Local account-security fixture returned an invalid row.");
        rows.push(row as Record<string, unknown>);
      }
    }
    requireUninterrupted();
    return rows;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
/** Initialize only the development generation; an existing different binding fails atomically. */
export async function initializeLocalAccountSecurity(localStateDir: string) {
  const generation = "local-development-v1";
  const rows = await runPrivateLocalSql(localStateDir, [
    {
      sql: "INSERT INTO account_security_environment(id,generation) VALUES('primary',?) ON CONFLICT(id) DO UPDATE SET generation=CASE WHEN generation=excluded.generation THEN generation ELSE NULL END",
      params: [generation],
    },
    {
      sql: "SELECT generation=? AS bound FROM account_security_environment WHERE id='primary'",
      params: [generation],
    },
  ]);
  if (rows.length !== 1 || rows[0]?.bound !== 1)
    throw new Error("Local account-security environment did not bind exactly.");
}
