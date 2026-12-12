import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { relative } from "node:path";
import { timingArtifacts } from "./verification-timings.mjs";

// Tests cover what the change can reach (ADR 0187); `--all` runs every test file.
const all = process.argv.includes("--all");
const checksOnly = process.argv.includes("--checks-only");
const artifacts = await timingArtifacts("verify");
const results = [];
await artifacts.write({
  type: "start",
  schemaVersion: 1,
  node: process.versions.node,
  all,
  checksOnly,
  startedAt: new Date().toISOString(),
});

async function check(name, args = []) {
  const started = performance.now();
  const status = await new Promise((resolve) => {
    const child = spawn("npm", ["run", name, ...args], {
      stdio: "inherit",
      env: { ...process.env, SENLO_VERIFY_TIMINGS_DIRECTORY: artifacts.directory },
    });
    child.once("error", () => resolve(1));
    child.once("exit", (code, signal) => resolve(signal ? 1 : (code ?? 1)));
  });
  const durationMilliseconds = performance.now() - started;
  const result = { name, status, durationMilliseconds };
  results.push(result);
  await artifacts.write({ type: "check", ...result });
  process.stdout.write(
    `[verify] ${name}: ${status === 0 ? "PASS" : "FAIL"} in ${(durationMilliseconds / 1000).toFixed(2)}s\n`,
  );
  return status;
}

const started = performance.now();
// Independent checks finish before tests start.
const checks = await Promise.allSettled(
  ["format:check", "lint", "typecheck", "db:drift", "build"].map((name) => check(name)),
);
process.exitCode = checks.some((result) => result.status !== "fulfilled" || result.value !== 0)
  ? 1
  : checksOnly
    ? 0
    : await check("test", all ? ["--", "--all"] : []).catch(() => 1);
const durationMilliseconds = performance.now() - started;
await artifacts.finish({
  schemaVersion: 1,
  complete: true,
  checksOnly,
  status: process.exitCode,
  durationMilliseconds,
  checks: results,
});
process.stdout.write(`[verify] total: ${(durationMilliseconds / 1000).toFixed(2)}s\n`);
process.stdout.write(
  `[verify] timing artifacts: ${relative(process.cwd(), artifacts.directory)}\n`,
);
