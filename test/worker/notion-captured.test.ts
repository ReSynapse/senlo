import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestApp } from "../support/app.ts";
import { capturedNotionPorts } from "../../src/worker/notion-captured.ts";
import { notionConfigured, notionConnectionPorts } from "../../src/worker/notion-ports.ts";
import type { AppBindings } from "../../src/worker/env.ts";
import * as dev from "../../src/core/contracts/notion-captured.ts";

test("captured fixture/provider cannot be enabled outside explicit local development", async (context) => {
  for (const overrides of [
    {},
    { NOTION_PROVIDER_MODE: "notion" },
    { APP_ENV: "production", NOTION_PROVIDER_MODE: "captured" },
    { APP_ENV: "staging", NOTION_PROVIDER_MODE: "captured" },
    { NOTION_PROVIDER_MODE: "invalid" },
  ] as Partial<AppBindings>[]) {
    await context.test(JSON.stringify(overrides), async () => {
      let factories = 0;
      const t = await createTestApp(overrides);
      try {
        for (const path of [dev.seedCapturedNotion.path, dev.setCapturedNotionOutcome.path])
          assert.equal((await t.request(path, { method: "POST", body: "{}" })).status, 404);
        assert.equal((await t.request(dev.getCapturedNotionAudit.path)).status, 404);
        assert.equal(notionConfigured(t.env), false);
        assert.throws(() => capturedNotionPorts(t.env));
        if (overrides.NOTION_PROVIDER_MODE && overrides.NOTION_PROVIDER_MODE !== "notion") {
          assert.throws(() =>
            notionConnectionPorts(t.env, () => {
              factories++;
              return null;
            }),
          );
          assert.equal(factories, 0);
        }
      } finally {
        await t.dispose();
      }
    });
  }
});
