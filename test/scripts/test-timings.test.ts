import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, readdir, lstat, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { testTimingCollector, timingArtifacts } from "../../scripts/verification-timings.mjs";

const counts = (failed = 0, cancelled = 0) => ({
  tests: 3,
  passed: 3 - failed - cancelled,
  failed,
  cancelled,
  skipped: 0,
  todo: 0,
  suites: 0,
  topLevel: 3,
});
const summary = (file: string | undefined, duration: number, failed = 0, cancelled = 0) => ({
  type: "test:summary",
  data: {
    file,
    duration_ms: duration,
    success: failed + cancelled === 0,
    counts: counts(failed, cancelled),
  },
});

test("timing summaries retain failed/cancelled files and actual suite wall time without counting nested events twice", () => {
  const collector = testTimingCollector("/project");
  collector.accept(summary("/project/test/a.test.ts", 300));
  collector.accept({
    type: "test:pass",
    data: { file: "/project/test/a.test.ts", details: { duration_ms: 250 } },
  });
  collector.accept(summary("/project/test/b.test.ts", 450, 1, 1));
  collector.accept(summary(undefined, 500, 1, 1));
  const result = collector.snapshot();
  assert.equal(result.complete, true);
  assert.equal(result.success, false);
  assert.equal(result.durationMilliseconds, 500);
  assert.deepEqual(
    result.files.map((file) => [file.file, file.durationMilliseconds]),
    [
      ["test/b.test.ts", 450],
      ["test/a.test.ts", 300],
    ],
  );
  assert.equal(result.files[0]?.counts.cancelled, 1);
  assert.equal(result.files[0]?.counts.failed, 1);
});

test("pooled files without a file summary are rebuilt from their tests as Node counts them", () => {
  const collector = testTimingCollector("/project");
  const event = (type: string, file: string, nesting: number, extra: object = {}) =>
    collector.accept({ type, data: { file, nesting, details: { duration_ms: 10 }, ...extra } });
  const pooled = "/project/test/pooled.test.ts";
  event("test:pass", pooled, 1);
  event("test:fail", pooled, 1, {
    details: { duration_ms: 5, error: { failureType: "cancelledByParent" } },
  });
  event("test:pass", pooled, 1, { skip: true });
  event("test:pass", pooled, 0, { details: { duration_ms: 40, type: "suite" } });
  event("test:fail", pooled, 0, { details: { duration_ms: 25, error: {} } });
  event("test:pass", pooled, 0, { todo: "later" });
  // A file summary, as process isolation sends, wins over its rebuilt row.
  event("test:pass", "/project/test/isolated.test.ts", 0);
  collector.accept(summary("/project/test/isolated.test.ts", 300));
  event("test:pass", "/elsewhere/private.test.ts", 0);
  collector.accept(summary(undefined, 500, 1, 1));
  const result = collector.snapshot();
  assert.equal(result.complete, true);
  assert.deepEqual(result.files, [
    { file: "test/isolated.test.ts", durationMilliseconds: 300, success: true, counts: counts() },
    {
      file: "test/pooled.test.ts",
      durationMilliseconds: 75,
      success: false,
      counts: {
        tests: 5,
        passed: 1,
        failed: 1,
        cancelled: 1,
        skipped: 1,
        todo: 1,
        suites: 1,
        topLevel: 3,
      },
    },
  ]);
});

test("missing final or malformed summaries remain incomplete and raw diagnostics never enter timing output", () => {
  const collector = testTimingCollector("/project");
  collector.accept({ type: "test:stderr", data: { message: "private-payload-sentinel" } });
  collector.accept({ type: "test:diagnostic", data: { message: "private-payload-sentinel" } });
  collector.accept(summary("/project/test/a.test.ts", 20));
  assert.equal(collector.snapshot().complete, false);
  assert.equal(collector.snapshot().durationMilliseconds, null);
  collector.accept(summary("/elsewhere/private-file.test.ts", 5));
  collector.accept({
    type: "test:summary",
    data: { file: "/project/test/b.test.ts", duration_ms: NaN, success: true, counts: counts() },
  });
  collector.accept(summary(undefined, 50));
  assert.equal(collector.snapshot().complete, false);
  assert.equal(collector.snapshot().unrecognizedSummaries, 2);
  assert.equal(JSON.stringify(collector.snapshot()).includes("private"), false);
});

test("timing artifacts use fresh private ignored directories, serialize writes and refuse outside/symlink/overwrite destinations", async () => {
  const root = await mkdtemp(join(tmpdir(), "timing-paths-"));
  const outside = await mkdtemp(join(tmpdir(), "timing-outside-"));
  const linkedRoot = await mkdtemp(join(tmpdir(), "timing-linked-root-"));
  try {
    const artifacts = await timingArtifacts("verify", { root });
    await Promise.all(Array.from({ length: 20 }, (_, index) => artifacts.write({ index })));
    await artifacts.finish({ complete: true });
    const rows = (await readFile(join(artifacts.directory, "verify-events.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).index);
    assert.deepEqual(
      rows,
      Array.from({ length: 20 }, (_, index) => index),
    );
    assert.equal((await lstat(artifacts.directory)).mode & 0o077, 0);
    assert.equal((await lstat(join(artifacts.directory, "verify-summary.json"))).mode & 0o077, 0);
    await assert.rejects(
      timingArtifacts("verify", { root, directory: outside }),
      /timing_directory/,
    );
    await assert.rejects(timingArtifacts("verify", { root, directory: artifacts.directory }), {
      code: "EEXIST",
    });
    const alias = join(root, "work", "verification", "run-link");
    await symlink(outside, alias);
    await assert.rejects(timingArtifacts("test", { root, directory: alias }), /timing_directory/);
    await symlink(outside, join(linkedRoot, "work"));
    await assert.rejects(timingArtifacts("test", { root: linkedRoot }), /timing_directory/);
    assert.deepEqual(await readdir(outside), []);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(linkedRoot, { recursive: true, force: true });
  }
});

for (const failing of [false, true])
  test(`real Node reporter ${failing ? "retains failures and cancellation with nonzero exit" : "retains spec and file/suite timings"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "timing-reporter-"));
    try {
      await mkdir(join(root, "test"));
      await writeFile(
        join(root, "test", "fixture.test.mjs"),
        failing
          ? 'import {test} from "node:test"; test("failed",()=>{throw new Error("private-error-sentinel")}); test("cancelled",{signal:AbortSignal.abort()},()=>{});'
          : 'import {test} from "node:test"; test("passed",()=>{});',
      );
      const reporter = fileURLToPath(new URL("../../scripts/test-timings.mjs", import.meta.url));
      const environment: NodeJS.ProcessEnv = { ...process.env, SENLO_VERIFY_TIMINGS_DIRECTORY: "" };
      // This deliberately starts an independent fixture runner, not a recursive
      // run inside this test file's inherited child-process context.
      delete environment.NODE_TEST_CONTEXT;
      delete environment.SENLO_TEST_PHASE;
      delete environment.SENLO_TEST_PHASE;
      const child = spawnSync(
        process.execPath,
        [
          "--test",
          "--test-concurrency=2",
          "--test-reporter=spec",
          `--test-reporter=${reporter}`,
          "--test-reporter-destination=stdout",
          "--test-reporter-destination=stdout",
          "test/fixture.test.mjs",
        ],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 10_000,
          env: environment,
        },
      );
      assert.equal(child.error, undefined);
      assert.equal(child.status, failing ? 1 : 0, child.stdout + child.stderr);
      assert.match(child.stdout, /\[timings\] test\/fixture.test.mjs:/);
      const runs = await readdir(join(root, "work", "verification"));
      assert.equal(runs.length, 1);
      const result = JSON.parse(
        await readFile(join(root, "work", "verification", runs[0]!, "test-summary.json"), "utf8"),
      );
      assert.equal(result.complete, true);
      assert.equal(result.streamEnded, true);
      assert.equal(result.success, !failing);
      assert.equal(result.files.length, 1);
      assert.equal(result.files[0].counts.cancelled, failing ? 1 : 0);
      assert.equal(result.concurrency, "2");
      assert.equal(JSON.stringify(result).includes("private-error-sentinel"), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

test("a reporter source failure after its successful final summary retains only incomplete evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "timing-source-failure-"));
  try {
    const reporter = new URL("../../scripts/test-timings.mjs", import.meta.url).href;
    const source = `import reporter from ${JSON.stringify(reporter)}; const source = async function*(){yield ${JSON.stringify(summary("test/finished.test.mjs", 20))}; yield ${JSON.stringify(summary(undefined, 30))}; throw new Error("private-stream-error-sentinel")}; for await (const output of reporter(source())) process.stdout.write(output);`;
    const environment: NodeJS.ProcessEnv = { ...process.env, SENLO_VERIFY_TIMINGS_DIRECTORY: "" };
    delete environment.NODE_TEST_CONTEXT;
    delete environment.SENLO_TEST_PHASE;
    const child = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      env: environment,
    });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 1);
    const runs = await readdir(join(root, "work", "verification"));
    assert.equal(runs.length, 1);
    const directory = join(root, "work", "verification", runs[0]!);
    const summaryText = await readFile(join(directory, "test-summary.json"), "utf8");
    const result = JSON.parse(summaryText);
    assert.equal(result.complete, false);
    assert.equal(result.streamEnded, false);
    assert.equal(result.success, null);
    // Observed counts/durations remain useful, but cannot establish a passing run.
    assert.deepEqual(result.counts, counts());
    assert.equal(result.durationMilliseconds, 30);
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].durationMilliseconds, 20);
    const eventText = await readFile(join(directory, "test-events.jsonl"), "utf8");
    assert.equal((summaryText + eventText).includes("private-stream-error-sentinel"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
