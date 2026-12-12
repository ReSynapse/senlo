import assert from "node:assert/strict";
import { test } from "node:test";
import { runFlows, shardFlows } from "../../tophat/lib/run-flows.ts";

const flows = [{ name: "first" }, { name: "broken" }, { name: "last" }];

test("fail-fast preserves the failure and identifies every unexecuted journey", async () => {
  const called: string[] = [];
  const { results, skipped } = await runFlows(
    flows,
    async (flow) => {
      called.push(flow.name);
      return { ok: flow.name !== "broken", evidence: flow.name };
    },
    true,
  );
  assert.deepEqual(called, ["first", "broken"]);
  assert.equal(results.at(-1)?.ok, false);
  assert.equal(results.at(-1)?.evidence, "broken");
  assert.deepEqual(skipped, ["last"]);
});

test("ordinary walks collect later failures and passing walks never skip coverage", async () => {
  const ordinary = await runFlows(flows, async (flow) => ({ ok: flow.name !== "broken" }), false);
  assert.equal(ordinary.results.length, flows.length);
  assert.deepEqual(ordinary.skipped, []);
  const passing = await runFlows(flows, async () => ({ ok: true }), true);
  assert.equal(passing.results.length, flows.length);
  assert.deepEqual(passing.skipped, []);
});

test("a harness exception propagates instead of producing a passing result", async () => {
  await assert.rejects(
    runFlows(
      flows,
      async () => {
        throw new Error("browser disconnected");
      },
      true,
    ),
    /browser disconnected/,
  );
});

test("shards walk every flow exactly once whatever the discovery order", () => {
  const many = Array.from({ length: 11 }, (_, index) => ({ name: `flow-${index}` }));
  const shards = [1, 2, 3].map((index) =>
    shardFlows(index === 2 ? [...many].reverse() : many, `${index}/3`),
  );
  const combined = shards.flat().map((flow) => flow.name);
  assert.equal(new Set(combined).size, many.length);
  assert.deepEqual(combined.sort(), many.map((flow) => flow.name).sort());
  assert.ok(shards.every((shard) => shard.length >= 3 && shard.length <= 4));
  assert.equal(shardFlows(many, "1/1").length, many.length);
});

test("an invalid or empty shard fails instead of dropping flows", () => {
  for (const spec of ["0/2", "3/2", "1/0", "2", "1/2/3", "a/b", " 1/2", "1/4"])
    assert.throws(() => shardFlows(flows, spec));
});
