import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { buildBrowserHarness } from "../build-browser-harness.mjs";
import { chromium, type Browser } from "@playwright/test";
test(
  "actual browser file selections and paged Proton/EML preflight keep exact bytes and fence quota/context failures",
  { timeout: 60000 },
  async (context) => {
    const built = await buildBrowserHarness({
        contents:
          'export {runSourceBrowserScenarios} from "./scripts/mail-archive/browser-source-scenarios.mjs";',
        sourcefile: "source-browser-check.ts",
        globalName: "SourcePlanTest",
      }),
      server = createServer((request, response) => {
        response.writeHead(200, {
          "Content-Type": request.url === "/adapter.js" ? "text/javascript" : "text/html",
          "Content-Security-Policy": "default-src 'self'; script-src 'self'",
        });
        response.end(
          request.url === "/adapter.js"
            ? built
            : '<!doctype html><title>Source preflight test</title><script src="/adapter.js"></script>',
        );
      });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      await page.goto("http://127.0.0.1:" + address.port);
      const result = await page.evaluate<{
        messages: number;
        pages: number;
        metadataCodeUnits: number;
        decodedFileBytes: number;
        exact: boolean;
        quotaRefused: boolean;
        cancelled: boolean;
        peerRetained: boolean;
        apiCalls: number;
      }>("SourcePlanTest.runSourceBrowserScenarios()");
      assert.equal(result.messages, 503);
      assert.equal(result.pages, 11);
      assert.ok(result.metadataCodeUnits > 262144);
      assert.equal(result.decodedFileBytes, 1024 * 1024 + 19);
      for (const value of [
        result.exact,
        result.quotaRefused,
        result.cancelled,
        result.peerRetained,
      ])
        assert.equal(value, true);
      assert.equal(result.apiCalls, 0);
      context.diagnostic(JSON.stringify(result));
    } finally {
      await browser?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);
