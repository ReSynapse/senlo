import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

// Node's fetch mocks accept redirect:"error", while the deployed Workers fetch
// rejects it before sending a request. Bundle the real adapter into workerd.
test("native Workers mail setup reads complete readiness and refuses every 3xx without following", async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createMailSetupInspector } from "./src/worker/mail-setup.ts";
        export default {
          async fetch(request) {
            const inspector = createMailSetupInspector({
              APP_ENV: "staging", PRODUCT_NAME: "mailbox",
              MAIL_SETUP_ZONE_ID: "a".repeat(32),
              MAIL_SETUP_DOMAINS: ["pilot.example.test"],
              MAIL_SETUP_READ_TOKEN: "synthetic-runtime-token",
            });
            try {
              const value = new URL(request.url).pathname === "/inspect"
                ? await inspector.inspect("pilot.example.test", "proof")
                : await inspector.ownership("pilot.example.test", "proof");
              return Response.json({ ok: true, value });
            } catch (error) {
              return Response.json({ ok: false, status: error.status });
            }
          },
        };
      `,
      resolveDir: resolve(import.meta.dirname, "../.."),
      sourcefile: "mail-setup-runtime-entry.ts",
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    write: false,
    logLevel: "silent",
  });
  let forbiddenOutbound = 0;
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      cf: false,
      workers: [
        {
          name: "inspector",
          modules: true,
          script: bundle.outputFiles[0]!.text,
          compatibilityDate: "2026-09-30",
          outboundService: "fixture",
        },
        {
          name: "fixture",
          modules: true,
          compatibilityDate: "2026-09-30",
          script: `
            let status = 200, calls = [];
            export default {
              async fetch(request) {
                const url = new URL(request.url);
                if (url.hostname === "control.local") {
                  if (url.pathname === "/reset") {
                    status = Number(url.searchParams.get("status")); calls = [];
                    return Response.json({ ok: true });
                  }
                  return Response.json(calls);
                }
                calls.push({
                  host: url.hostname, path: url.pathname, method: request.method,
                  authenticated: request.headers.has("Authorization"),
                  ...(url.hostname === "cloudflare-dns.com"
                    ? { dnsType: url.searchParams.get("type") } : {}),
                });
                if (url.hostname === "redirect-target.invalid")
                  return Response.json({ unexpectedFollow: true });
                if (status >= 300 && status <= 399)
                  return new Response(null, {
                    status, headers: { Location: "https://redirect-target.invalid/final" },
                  });
                if (url.hostname === "cloudflare-dns.com")
                  return Response.json({
                    Status: 0,
                    Answer: url.searchParams.get("type") === "TXT"
                      ? [{ type: 16, data: '"senlo-verification=proof"' }]
                      : [1, 2, 3].map(n => ({ type: 15, data: "10 route" + n + ".mx.cloudflare.net." })),
                  });
                const zonePath = "/client/v4/zones/" + "a".repeat(32);
                if (url.hostname !== "api.cloudflare.com")
                  return new Response(null, { status: 500 });
                if (url.pathname === zonePath)
                  return Response.json({ success: true, result: {
                    id: "a".repeat(32), name: "example.test", status: "active",
                  } });
                if (url.pathname === zonePath + "/email/sending/subdomains")
                  return Response.json({ success: true, result: [
                    { name: "pilot.example.test", enabled: true },
                  ] });
                if (url.pathname === zonePath + "/email/routing/rules") {
                  const addresses = ["alex@pilot.example.test", "admin@example.test", "info@example.test", "archive@example.test"];
                  return Response.json({
                    success: true,
                    result: addresses.map((value, at) => ({
                      id: "rule-" + at, enabled: true,
                      matchers: [{ type: "literal", field: "to", value }],
                      actions: at === 0
                        ? [{ type: "worker", value: ["mailbox-staging"] }]
                        : [{ type: "forward", value: ["owner@example.test"] }],
                    })),
                    // Cloudflare may omit total_pages even for a complete page.
                    result_info: { page: 1, per_page: 50, count: 4, total_count: 4 },
                  });
                }
                return new Response(null, { status: 500 });
              },
            };
          `,
          outboundService: async () => {
            forbiddenOutbound++;
            throw new Error("External network is forbidden in this fixture.");
          },
        },
      ],
    }),
  );
  try {
    // Miniflare's conditional Worker-type replacement misidentifies its Fetcher
    // as a Request in this project's generated types. Keep this port narrow.
    type LocalWorker = { fetch(input: string): Promise<{ json(): Promise<unknown> }> };
    const inspector = (await runtime.getWorker("inspector")) as unknown as LocalWorker;
    const fixture = (await runtime.getWorker("fixture")) as unknown as LocalWorker;
    const reset = (status: number) => fixture.fetch(`https://control.local/reset?status=${status}`);
    const calls = async () =>
      (await (await fixture.fetch("https://control.local/calls")).json()) as {
        host: string;
        path: string;
        method: string;
        authenticated: boolean;
        dnsType?: string;
      }[];
    await reset(200);
    assert.deepEqual(await (await inspector.fetch("https://probe.local/ownership")).json(), {
      ok: true,
      value: true,
    });
    assert.deepEqual(await calls(), [
      {
        host: "cloudflare-dns.com",
        path: "/dns-query",
        method: "GET",
        authenticated: false,
        dnsType: "TXT",
      },
    ]);
    await reset(200);
    assert.deepEqual(await (await inspector.fetch("https://probe.local/inspect")).json(), {
      ok: true,
      value: { ownership: true, sender: true, mx: true, addresses: ["alex@pilot.example.test"] },
    });
    const zonePath = `/client/v4/zones/${"a".repeat(32)}`;
    assert.deepEqual(await calls(), [
      { host: "api.cloudflare.com", path: zonePath, method: "GET", authenticated: true },
      {
        host: "api.cloudflare.com",
        path: `${zonePath}/email/sending/subdomains`,
        method: "GET",
        authenticated: true,
      },
      {
        host: "api.cloudflare.com",
        path: `${zonePath}/email/routing/rules`,
        method: "GET",
        authenticated: true,
      },
      {
        host: "cloudflare-dns.com",
        path: "/dns-query",
        method: "GET",
        authenticated: false,
        dnsType: "MX",
      },
      {
        host: "cloudflare-dns.com",
        path: "/dns-query",
        method: "GET",
        authenticated: false,
        dnsType: "TXT",
      },
    ]);
    for (const path of ["ownership", "inspect"])
      for (let status = 300; status <= 399; status++) {
        await reset(status);
        assert.deepEqual(
          await (await inspector.fetch(`https://probe.local/${path}`)).json(),
          { ok: false, status: 503 },
          `${path} must reject status ${status}`,
        );
        const reads = await calls();
        assert.equal(reads.length, 1, `${path} must not follow status ${status}`);
        assert.equal(
          reads[0]!.host,
          path === "inspect" ? "api.cloudflare.com" : "cloudflare-dns.com",
        );
        assert.equal(reads[0]!.authenticated, path === "inspect");
      }
    assert.equal(forbiddenOutbound, 0);
  } finally {
    await runtime.dispose();
  }
});
