import assert from "node:assert/strict";
import { test } from "node:test";
import { formatStorageBytes, SERVICE_POLICY } from "../../src/core/contracts/service-policy.ts";

test("policy pages quote the enforced storage quota in readable units", () => {
  assert.equal(formatStorageBytes(SERVICE_POLICY.workspaceStorageBytes), "15 GB");
  assert.equal(formatStorageBytes(512), "512 B");
  assert.equal(formatStorageBytes(1.5 * 1024 ** 2), "1.5 MB");
});
