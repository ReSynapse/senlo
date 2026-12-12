import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  ISOLATED_TEST_FILES,
  poolShards,
  pooledProcesses,
  testPhases,
} from "../../scripts/test-phases.mjs";
import { mergeTestSummaries } from "../../scripts/verification-timings.mjs";

test("phases keep the exact selection and pool every file outside ISOLATED_TEST_FILES", () => {
  const selection = ["test/b.test.ts", "./test/c.test.ts", "test/a.test.ts", "test/a.test.ts"];
  const phases = testPhases(selection, 6, "/project");
  assert.deepEqual(phases, [{ name: "pooled", concurrency: 6, files: selection }]);
  assert.deepEqual(testPhases([], 2, "/project"), []);
  for (const file of ISOLATED_TEST_FILES) assert.ok(existsSync(file), file);
});

test("pool shards balance recorded durations, keep every file once and count unrecorded files as the mean", () => {
  const durations = new Map([
    ["test/slow.test.ts", 90],
    ["test/mid.test.ts", 50],
    ["test/a.test.ts", 30],
    ["test/b.test.ts", 30],
  ]);
  const files = ["test/a.test.ts", "./test/slow.test.ts", "test/b.test.ts", "test/mid.test.ts"];
  assert.deepEqual(poolShards(files, 2, durations, "/project"), [
    ["./test/slow.test.ts"],
    ["test/mid.test.ts", "test/a.test.ts", "test/b.test.ts"],
  ]);
  // An unrecorded file costs the mean (50), so it goes before the 30s.
  assert.deepEqual(poolShards([...files, "test/new.test.ts"], 2, durations, "/project"), [
    ["./test/slow.test.ts", "test/a.test.ts"],
    ["test/mid.test.ts", "test/new.test.ts", "test/b.test.ts"],
  ]);
  assert.deepEqual(poolShards(["test/a.test.ts"], 6, new Map(), "/project"), [["test/a.test.ts"]]);
  assert.deepEqual(poolShards([], 6), []);
  // About eight files per process: at least one and at most eight per slot.
  assert.equal(pooledProcesses(3, 2), 2);
  assert.equal(pooledProcesses(20, 6), 6);
  assert.equal(pooledProcesses(100, 6), 13);
  assert.equal(pooledProcesses(371, 6), 47);
  assert.equal(pooledProcesses(1000, 6), 48);
});

const counts = (tests: number, failed = 0) => ({
  tests,
  passed: tests - failed,
  failed,
  cancelled: 0,
  skipped: 0,
  todo: 0,
  suites: 0,
  topLevel: tests,
});
const phase = (name: string, status: number, summary: unknown) => ({
  name,
  concurrency: name === "pooled" ? 6 : 1,
  status,
  summary,
});
const summary = (files: [string, number, number][], failed = 0) => ({
  schemaVersion: 1,
  complete: true,
  success: failed === 0,
  durationMilliseconds: files.reduce((total, [, duration]) => total + duration, 0),
  counts: counts(
    files.reduce((total, [, , tests]) => total + tests, 0),
    failed,
  ),
  unrecognizedSummaries: 0,
  files: files.map(([file, durationMilliseconds, tests]) => ({
    file,
    durationMilliseconds,
    success: true,
    counts: counts(tests),
    private: "sentinel",
  })),
});

test("merged phase evidence adds counts and sequential suite time and fails closed", () => {
  const passed = mergeTestSummaries([
    phase(
      "pooled",
      0,
      summary([
        ["test/a.test.ts", 30, 2],
        ["test/b.test.ts", 50, 1],
      ]),
    ),
    phase("isolated", 0, summary([["test/r.test.ts", 40, 3]])),
  ]);
  assert.equal(passed.complete, true);
  assert.equal(passed.success, true);
  assert.equal(passed.durationMilliseconds, 120);
  assert.deepEqual(passed.counts, counts(6));
  assert.deepEqual(
    passed.files.map((file) => file.file),
    ["test/b.test.ts", "test/r.test.ts", "test/a.test.ts"],
  );
  assert.equal(JSON.stringify(passed).includes("sentinel"), false);
  assert.deepEqual(
    passed.phases.map(({ name, concurrency, files }) => [name, concurrency, files]),
    [
      ["pooled", 6, 2],
      ["isolated", 1, 1],
    ],
  );

  const failed = mergeTestSummaries([
    phase("pooled", 1, summary([["test/a.test.ts", 30, 2]], 1)),
    phase("isolated", 0, summary([["test/r.test.ts", 40, 3]])),
  ]);
  assert.equal(failed.complete, true);
  assert.equal(failed.success, false);
  assert.deepEqual(failed.counts, counts(5, 1));

  // A nonzero process exit cannot be outvoted by a passing summary.
  assert.equal(
    mergeTestSummaries([phase("pooled", 1, summary([["test/a.test.ts", 1, 1]]))]).success,
    false,
  );
  for (const broken of [null, { ...summary([]), complete: false }, { schemaVersion: 2 }]) {
    const merged = mergeTestSummaries([
      phase("pooled", 0, summary([["test/a.test.ts", 30, 2]])),
      phase("isolated", 0, broken),
    ]);
    assert.equal(merged.complete, false);
    assert.equal(merged.success, null);
  }
  assert.equal(mergeTestSummaries([]).complete, false);
});

for (const failing of [false, true])
  test(`runner ${failing ? "reports a pooled failure without leaking its details" : "shares pooled processes and records every file"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "senlo-test-phases-"));
    try {
      await symlink(
        fileURLToPath(new URL("../../node_modules", import.meta.url)),
        join(root, "node_modules"),
      );
      await mkdir(join(root, "test"), { recursive: true });
      const log = join(root, "order.log");
      const fixture = (name: string, body = "") =>
        `import {test} from "node:test"; import {appendFileSync} from "node:fs"; test(${JSON.stringify(name)}, async () => { appendFileSync(${JSON.stringify(log)}, "start ${name} " + process.pid + "\\n"); await new Promise((r) => setTimeout(r, 150)); appendFileSync(${JSON.stringify(log)}, "end ${name}\\n"); ${body} });`;
      await writeFile(join(root, "test", "a.test.ts"), fixture("a"));
      await writeFile(join(root, "test", "m.test.ts"), fixture("m"));
      await writeFile(
        join(root, "test", "z.test.ts"),
        fixture("z", failing ? 'throw new Error("private-error-sentinel");' : ""),
      );
      const environment: NodeJS.ProcessEnv = {
        ...process.env,
        SENLO_VERIFY_TIMINGS_DIRECTORY: "",
        SENLO_TEST_CONCURRENCY: "2",
      };
      delete environment.NODE_TEST_CONTEXT;
      const child = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("../../scripts/test.mjs", import.meta.url)),
          "test/a.test.ts",
          "test/m.test.ts",
          "test/z.test.ts",
        ],
        { cwd: root, encoding: "utf8", timeout: 60_000, env: environment },
      );
      assert.equal(child.error, undefined);
      assert.equal(child.status, failing ? 1 : 0, child.stdout + child.stderr);
      const order = (await readFile(log, "utf8")).trim().split("\n");
      const started = (name: string) =>
        order.findIndex((line) => line.startsWith(`start ${name} `));
      // Three pooled files share the two processes.
      const pids = new Set(["a", "m", "z"].map((name) => order[started(name)]!.split(" ").at(-1)));
      assert.equal(pids.size, 2, order.join(", "));
      assert.match(child.stdout, /\[test\] pooled phase: 3 files in 2 processes, 2 at a time/);
      assert.match(
        child.stdout,
        new RegExp(`\\[timings\\] tests: ${failing ? "FAIL" : "PASS"}; 3 file summaries`),
      );
      const runs = await readdir(join(root, "work", "verification"));
      assert.equal(runs.length, 1);
      const directory = join(root, "work", "verification", runs[0]!);
      assert.deepEqual((await readdir(directory)).sort(), [
        "test-events.jsonl",
        "test-pooled1-events.jsonl",
        "test-pooled1-summary.json",
        "test-pooled2-events.jsonl",
        "test-pooled2-summary.json",
        "test-summary.json",
      ]);
      const result = JSON.parse(await readFile(join(directory, "test-summary.json"), "utf8"));
      assert.equal(result.complete, true);
      assert.equal(result.success, !failing);
      assert.equal(result.counts.tests, 3);
      assert.equal(result.counts.failed, failing ? 1 : 0);
      assert.equal(result.files.length, 3);
      const pooled = result.files.find((file: { file: string }) => file.file === "test/m.test.ts");
      assert.equal(pooled.counts.tests, 1);
      assert.equal(pooled.counts.passed, 1);
      assert.ok(pooled.durationMilliseconds >= 100);
      assert.deepEqual(
        result.phases.map((entry: { name: string; status: number }) => [entry.name, entry.status]),
        [["pooled", failing ? 1 : 0]],
      );
      const events = (await readFile(join(directory, "test-events.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).type);
      assert.deepEqual(events, ["start", "phase"]);
      for (const name of await readdir(directory))
        assert.equal(
          (await readFile(join(directory, name), "utf8")).includes("private-error-sentinel"),
          false,
        );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
