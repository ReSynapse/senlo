import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

for (const [failed, all, checksOnly] of [
  ["", false],
  ["lint", false],
  ["test", false],
  ["", true],
  ["", false, true],
] as const) {
  const gate = "test";
  test(`verification ${all ? "--all passes to the test gate" : failed === "test" ? "records a failed test gate with nonzero final status" : failed ? "blocks tests after a failed check" : "retains every gate before running tests"}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "senlo-verify-"));
    try {
      const log = join(directory, "calls.jsonl");
      await writeFile(
        join(directory, "npm"),
        `#!${process.execPath}\nconst fs = require('node:fs');\nconst name = process.argv[3];\nfs.appendFileSync(process.env.VERIFY_CALL_LOG, JSON.stringify(process.argv.slice(3).join(' ')) + '\\n');\nprocess.exitCode = name === process.env.VERIFY_FAILED_CHECK ? 1 : 0;\n`,
        { mode: 0o700 },
      );
      const child = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("../../scripts/verify.mjs", import.meta.url)),
          ...(all ? ["--all"] : []),
          ...(checksOnly ? ["--checks-only"] : []),
        ],
        {
          cwd: directory,
          encoding: "utf8",
          timeout: 10000,
          env: {
            ...process.env,
            PATH: directory + delimiter + process.env.PATH,
            VERIFY_CALL_LOG: log,
            VERIFY_FAILED_CHECK: failed,
          },
        },
      );
      assert.equal(child.error, undefined);
      assert.equal(child.status, failed ? 1 : 0, child.stdout + child.stderr);
      const calls = (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string);
      assert.deepEqual(calls.filter((name) => !name.startsWith(gate)).sort(), [
        "build",
        "db:drift",
        "format:check",
        "lint",
        "typecheck",
      ]);
      assert.deepEqual(
        calls.filter((name) => name.startsWith(gate)),
        failed === "lint" || checksOnly ? [] : [all ? `${gate} -- --all` : gate],
      );
      if (!failed && !checksOnly) assert.ok(calls.at(-1)!.startsWith(gate));
      const timingPath = child.stdout.match(/\[verify\] timing artifacts: (.+)/)?.[1];
      assert.ok(timingPath);
      const timings = JSON.parse(
        await readFile(join(directory, timingPath, "verify-summary.json"), "utf8"),
      );
      assert.equal(timings.complete, true);
      assert.equal(timings.status, failed ? 1 : 0);
      assert.equal(timings.checksOnly, Boolean(checksOnly));
      assert.equal(timings.checks.length, failed === "lint" || checksOnly ? 5 : 6);
      assert.ok(timings.durationMilliseconds >= 0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}
