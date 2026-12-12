import assert from "node:assert/strict";
import { test } from "node:test";
import { aiRunOptions } from "../../src/worker/ai-gateway.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import { mailExtractionProvider } from "../../src/worker/mail-extraction-binding.ts";

test("Workers AI calls go through the configured gateway without logs or cache", async () => {
  assert.deepEqual(aiRunOptions({}), {});
  assert.deepEqual(aiRunOptions({ AI_GATEWAY_ID: " " }), {});
  const calls: unknown[][] = [];
  const env = {
    AI_GATEWAY_ID: "mailbox-staging",
    AI: {
      async run(...args: unknown[]) {
        calls.push(args);
        return {};
      },
    },
  } as unknown as AppBindings;
  await mailExtractionProvider(env)!.run("@cf/cloudflare/clairic", {} as never);
  assert.deepEqual(calls[0]![2], {
    gateway: { id: "mailbox-staging", skipCache: true, collectLog: false },
  });
});
