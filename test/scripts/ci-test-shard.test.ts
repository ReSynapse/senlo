import assert from "node:assert/strict";
import { globSync } from "node:fs";
import { test } from "node:test";
import { testShard } from "../../scripts/ci-test-shard.mjs";

test("CI shards cover every test file once and do not depend on discovery order", () => {
  const files = globSync("test/**/*.test.ts");
  const shards: [string[], string[]] = [
    testShard(files, 1, 2),
    testShard([...files].reverse(), 2, 2),
  ];
  const combined = shards.flat();
  assert.equal(new Set(combined).size, combined.length);
  assert.deepEqual(combined.sort(), [...files].sort());
  assert.ok(Math.abs(shards[0].length - shards[1].length) <= 1);
  assert.deepEqual(testShard([...files].reverse(), 1, 2), shards[0]);
});

test("invalid or empty shards fail instead of silently dropping coverage", () => {
  for (const [index, count] of [
    [0, 2],
    [3, 2],
    [1, 0],
    [1.5, 2],
    [1, NaN],
    [1, 3],
  ] as const)
    assert.throws(() => testShard(["a", "b"], index, count));
});
