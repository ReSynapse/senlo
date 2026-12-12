import { spawn } from "node:child_process";
import { globSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { performance } from "node:perf_hooks";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { poolShards, pooledProcesses, testPhases } from "./test-phases.mjs";
import { selectChangedTests } from "./test-selection.mjs";
import {
  mergeTestSummaries,
  recordedFileDurations,
  timingArtifacts,
} from "./verification-timings.mjs";

/** Runs the selected files in phases: most files share a host-sized number of
 * processes (ADR 0184), isolated files keep a process each (ADR 0108). Without
 * file arguments it runs the files that the change since `origin/main` can reach
 * (ADR 0187); `--all` runs every file. Named files run exactly as given. */
const args = process.argv.slice(2);
const all = args.includes("--all");
const explicit = args.filter((arg) => arg !== "--all");
const tier = explicit.length ? [] : globSync("test/**/*.test.ts").sort();
const selection = explicit.length || all ? null : selectChangedTests(tier);
const files = explicit.length ? explicit : (selection?.files ?? tier);
if (selection?.reason)
  process.stdout.write(`[test] running all ${tier.length} files: ${selection.reason}\n`);
else if (selection)
  process.stdout.write(
    `[test] selected ${files.length} of ${tier.length} files reached by ${selection.changed} changed files since ${selection.base.slice(0, 12)}; \`--all\` runs every file\n`,
  );
// Whole-tier runs print dots plus every failure's details; named files keep spec.
const progress = explicit.length ? "spec" : "dot";
const configured = Number(process.env.SENLO_TEST_CONCURRENCY);
const concurrency =
  Number.isSafeInteger(configured) && configured > 0
    ? configured
    : Math.max(2, Math.min(6, availableParallelism() - 4));
const phases = testPhases(files, concurrency);
const reporter = fileURLToPath(new URL("./test-timings.mjs", import.meta.url));

const artifacts = await timingArtifacts("test", {
  directory: process.env.SENLO_VERIFY_TIMINGS_DIRECTORY,
});
await artifacts.write({
  type: "start",
  schemaVersion: 1,
  node: process.versions.node,
  startedAt: new Date().toISOString(),
  phases: phases.map(({ name, concurrency, files }) => ({
    name,
    concurrency,
    files: files.length,
  })),
});

function run(name, args, forward) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--test",
        `--test-reporter=${progress}`,
        `--test-reporter=${reporter}`,
        "--test-reporter-destination=stdout",
        "--test-reporter-destination=stdout",
        ...args,
      ],
      {
        stdio: ["inherit", forward ? "pipe" : "inherit", "inherit"],
        env: {
          ...process.env,
          ...(forward && process.stdout.isTTY ? { FORCE_COLOR: "1" } : {}),
          SENLO_VERIFY_TIMINGS_DIRECTORY: artifacts.directory,
          SENLO_TEST_PHASE: name,
        },
      },
    );
    const flush = forward ? forwardLines(child.stdout) : () => {};
    child.once("error", () => resolve(1));
    child.once("exit", (code, signal) => {
      flush();
      resolve(signal ? 1 : (code ?? 1));
    });
  });
}

/** Pooled processes print at once: progress passes through whole lines, and each
 * process's failure report is held until it exits so reports never interleave. */
function forwardLines(stream) {
  let pending = "",
    held = null;
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    pending += chunk;
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
      const line = pending.slice(0, end + 1);
      pending = pending.slice(end + 1);
      if (held === null && /Failed tests:|failing tests:/.test(line)) held = "";
      if (held === null) process.stdout.write(line);
      else held += line;
    }
  });
  return () => process.stdout.write((held ?? "") + pending);
}

const summaryOf = (name) =>
  readFile(join(artifacts.directory, `test-${name}-summary.json`), "utf8")
    .then(JSON.parse)
    .catch(() => null);

/** Pooled batches run through a queue, `concurrency` at a time. A fresh process
 * per batch caps the heap and fixture runtimes a long-lived process accumulates. */
async function runPooled(phase) {
  const started = performance.now();
  const batches = poolShards(
    phase.files,
    pooledProcesses(phase.files.length, phase.concurrency),
    await recordedFileDurations(),
  );
  const statuses = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(phase.concurrency, batches.length) }, async () => {
      while (next < batches.length) {
        const index = next++;
        statuses[index] = await run(
          `pooled${index + 1}`,
          ["--experimental-test-isolation=none", ...batches[index]],
          true,
        );
      }
    }),
  );
  const merged = mergeTestSummaries(
    await Promise.all(
      batches.map(async (_, index) => ({
        name: `pooled${index + 1}`,
        concurrency: 1,
        status: statuses[index],
        summary: await summaryOf(`pooled${index + 1}`),
      })),
    ),
  );
  return {
    status: statuses.some((status) => status !== 0) ? 1 : 0,
    summary: { ...merged, durationMilliseconds: performance.now() - started },
  };
}

// A failed phase still runs the later ones: one run reports every failure.
const results = [];
for (const phase of phases) {
  const pooled = phase.name === "pooled";
  process.stdout.write(
    pooled
      ? `[test] pooled phase: ${phase.files.length} files in ${pooledProcesses(phase.files.length, phase.concurrency)} processes, ${phase.concurrency} at a time\n`
      : `[test] ${phase.name} phase: ${phase.files.length} files at concurrency ${phase.concurrency}\n`,
  );
  const { status, summary } = pooled
    ? await runPooled(phase)
    : {
        status: await run(phase.name, [`--test-concurrency=${phase.concurrency}`, ...phase.files]),
        summary: await summaryOf(phase.name),
      };
  results.push({ name: phase.name, concurrency: phase.concurrency, status, summary });
  await artifacts.write({ type: "phase", ...mergeTestSummaries(results.slice(-1)).phases[0] });
}

// A change no test reaches (docs, unreferenced pages) selects nothing and passes.
const merged = files.length
  ? mergeTestSummaries(results)
  : { ...mergeTestSummaries([]), complete: true, success: true, streamEnded: true };
await artifacts.finish({
  ...merged,
  node: process.versions.node,
  concurrency: String(concurrency),
});
const outcome = merged.complete ? (merged.success ? "PASS" : "FAIL") : "INCOMPLETE";
process.stdout.write(`[timings] tests: ${outcome}; ${merged.files.length} file summaries\n`);
for (const file of merged.files.filter((file, index) => index < 10 || !file.success))
  process.stdout.write(
    `[timings] ${file.file}: ${(file.durationMilliseconds / 1000).toFixed(2)}s ${file.success ? "PASS" : "FAIL"}; ${file.counts.tests} tests, ${file.counts.failed} failed, ${file.counts.cancelled} cancelled\n`,
  );
process.stdout.write(
  `[timings] files are independent durations; suite wall time is the sum of phase times, not of files. Artifacts: ${relative(process.cwd(), artifacts.directory)}\n`,
);
process.exitCode = merged.success === true ? 0 : 1;
