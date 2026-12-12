import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForStableNetwork } from "../../tophat/lib/network-readiness.ts";

test("network readiness requires a continuous stability interval after the last observed change", async () => {
  let clock = 0;
  await waitForStableNetwork({
    now: () => clock,
    pause: async (ms) => {
      clock += ms;
    },
    snapshot: () => (clock < 200 ? "initial" : clock < 500 ? "bridge" : "ready"),
    stableMs: 300,
    deadlineMs: 1500,
  });
  assert.equal(clock, 800);
});

test("unsettled networking fails the prerequisite instead of launching or retrying a browser", async () => {
  let clock = 0;
  await assert.rejects(
    waitForStableNetwork({
      now: () => clock,
      pause: async (ms) => {
        clock += ms;
      },
      snapshot: () => String(clock),
      stableMs: 300,
      deadlineMs: 500,
    }),
    /did not settle/,
  );
  assert.equal(clock, 500);
});
