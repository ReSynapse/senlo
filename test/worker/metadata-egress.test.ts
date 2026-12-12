import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

// Node cannot load cloudflare:workers. Only its base and native container port
// are substituted; the real adapter, recovery helper and HTTPException execute.
test("native metadata adapter preserves singleton allocation and fences asynchronous dispatch", () => {
  const result = spawnSync(
    process.execPath,
    ["--experimental-vm-modules", "test/support/metadata-egress-fixture.mjs"],
    { cwd: process.cwd(), encoding: "utf8", timeout: 10_000, maxBuffer: 1024 * 1024 },
  );
  assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stdout}\n${result.stderr}`);
  assert.deepEqual(JSON.parse(result.stdout), {
    pureChecks: 17,
    passed: 17,
    realContainerStarts: 0,
    providerWrites: 0,
  });
});
