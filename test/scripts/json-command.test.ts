import assert from "node:assert/strict";
import { test } from "node:test";
import { jsonCommand } from "../../scripts/json-command.mjs";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a JSON CLI that ignores termination is stopped after its complete result", async () => {
  const result = (await jsonCommand(
    process.execPath,
    [
      "-e",
      "process.on('SIGTERM', () => {}); console.log(JSON.stringify({pid: process.pid})); setInterval(() => {}, 1000)",
    ],
    { shutdownMs: 100, timeoutMs: 2000 },
  )) as { pid: number };
  try {
    await delay(250);
    assert.throws(() => process.kill(result.pid, 0), /ESRCH/);
  } finally {
    try {
      process.kill(-result.pid, "SIGKILL");
    } catch {
      /* Already gone. */
    }
  }
});
test("malformed results and missing executables fail instead of claiming a migration succeeded", async () => {
  await assert.rejects(
    jsonCommand(process.execPath, ["-e", "console.log('not json')"], { shutdownMs: 20 }),
    /exited with 0/,
  );
  await assert.rejects(
    jsonCommand("/senlo-test-missing-command", [], { shutdownMs: 20 }),
    /ENOENT/,
  );
});
test("a CLI that prints no result has a bounded timeout", async () => {
  await assert.rejects(
    jsonCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      shutdownMs: 20,
      timeoutMs: 100,
    }),
    /timed out/,
  );
});
