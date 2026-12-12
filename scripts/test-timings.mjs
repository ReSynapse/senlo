import { relative } from "node:path";
import { testTimingCollector, timingArtifacts } from "./verification-timings.mjs";

/** Additive to spec; never copy stdout, errors, payloads or test diagnostics. */
export default async function* testTimings(source) {
  // scripts/test.mjs runs phases one after another and merges their summaries.
  const phase = process.env.SENLO_TEST_PHASE;
  if (phase && !/^[a-z]+\d*$/.test(phase)) throw new Error("timing_phase");
  const artifacts = await timingArtifacts(phase ? `test-${phase}` : "test", {
    directory: process.env.SENLO_VERIFY_TIMINGS_DIRECTORY,
  });
  const collector = testTimingCollector();
  const metadata = {
    node: process.versions.node,
    concurrency:
      process.execArgv.find((arg) => arg.startsWith("--test-concurrency="))?.split("=")[1] ??
      "default",
  };
  await artifacts.write({
    type: "start",
    schemaVersion: 1,
    startedAt: new Date().toISOString(),
    ...metadata,
  });
  let ended = false;
  try {
    for await (const event of source) {
      const row = collector.accept(event);
      if (row) await artifacts.write(row);
    }
    ended = true;
  } finally {
    const observed = collector.snapshot();
    await artifacts.finish({
      ...observed,
      complete: ended && observed.complete,
      success: ended ? observed.success : null,
      streamEnded: ended,
      ...metadata,
    });
  }
  const summary = collector.snapshot();
  if (!summary.complete || !summary.success) process.exitCode = 1;
  const outcome = summary.complete ? (summary.success ? "PASS" : "FAIL") : "INCOMPLETE";
  if (phase) {
    yield `[timings] ${phase} phase: ${outcome}; ${summary.files.length} file summaries\n`;
    return;
  }
  yield `[timings] tests: ${outcome}; ${summary.files.length} file summaries\n`;
  for (const file of summary.files.slice(0, 10))
    yield `[timings] ${file.file}: ${(file.durationMilliseconds / 1000).toFixed(2)}s ${file.success ? "PASS" : "FAIL"}; ${file.counts.tests} tests, ${file.counts.failed} failed, ${file.counts.cancelled} cancelled\n`;
  yield `[timings] files are independent durations; suite wall time is not their sum. Artifacts: ${relative(process.cwd(), artifacts.directory)}\n`;
}
