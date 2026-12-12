import assert from "node:assert/strict";
import { test } from "node:test";
import { createDomainProvider } from "../../src/worker/domains.ts";
import type { AppBindings } from "../../src/worker/env.ts";

type Rule = { enabled: boolean; actions: { type: string; value: string[] }[] };
const disabled: Rule = { enabled: false, actions: [] };
const own: Rule = { enabled: true, actions: [{ type: "worker", value: ["mailbox-staging"] }] };
const foreign: Rule = {
  enabled: true,
  actions: [{ type: "forward", value: ["fixture@example.test"] }],
};
type DNS = { type: string; name: string; content: string; priority?: number };
async function run(
  rules: Rule[],
  work: (setup: () => Promise<boolean>, writes: string[]) => Promise<void>,
  zone: { records?: DNS[]; expected?: DNS[] } = {},
) {
  const previous = globalThis.fetch,
    writes: string[] = [];
  let checks = 0;
  globalThis.fetch = async (input, init) => {
    const path = new URL(String(input)).pathname,
      method = init?.method ?? "GET";
    if (method !== "GET") writes.push(path);
    let result: unknown = {};
    if (path === "/client/v4/zones/zone") result = { status: "active" };
    if (path.endsWith("/email/routing/rules/catch_all"))
      result = rules[Math.min(checks++, rules.length - 1)];
    if (path.endsWith("/email/sending/subdomains"))
      result = [{ tag: "sender", name: "example.test", enabled: true }];
    if (path.endsWith("/dns_records")) result = zone.records ?? [];
    if (path.endsWith("/subdomains/sender/dns")) result = zone.expected ?? [];
    if (path.endsWith("/subdomains/sender"))
      result = { tag: "sender", name: "example.test", enabled: true };
    return Response.json({ success: true, result });
  };
  try {
    const provider = createDomainProvider({
      APP_ENV: "staging",
      PRODUCT_NAME: "mailbox",
      CF_ACCOUNT_ID: "fixture-account",
      CF_REGISTRAR_TOKEN: "synthetic-token",
    } as AppBindings)!;
    await work(() => provider.setup("zone", "example.test"), writes);
  } finally {
    globalThis.fetch = previous;
  }
}
test("foreign and mixed catch-all actions refuse before any setup write", async () => {
  for (const rule of [foreign, { enabled: true, actions: [...own.actions, ...foreign.actions] }])
    await run([rule], async (setup, writes) => {
      await assert.rejects(setup, (error) => (error as { status: number }).status === 409);
      assert.deepEqual(writes, []);
    });
});
test("a catch-all changed during setup is not replaced by the final PUT", async () =>
  run([disabled, foreign], async (setup, writes) => {
    await assert.rejects(setup, (error) => (error as { status: number }).status === 409);
    assert.ok(writes.some((path) => path.endsWith("/email/routing/dns")));
    assert.equal(
      writes.some((path) => path.endsWith("/email/routing/rules/catch_all")),
      false,
    );
  }));
test("an unchanged exact Worker action completes the existing setup", async () =>
  run([own, own], async (setup, writes) => {
    assert.equal(await setup(), true);
    assert.equal(
      writes.filter((path) => path.endsWith("/email/routing/rules/catch_all")).length,
      1,
    );
  }));
const otherProviderMx: DNS = {
  type: "MX",
  name: "example.test",
  content: "mail.provider.example",
  priority: 10,
};
test("a domain whose mail arrives elsewhere keeps its MX and still completes setup", async () =>
  run(
    [disabled, disabled],
    async (setup, writes) => {
      assert.equal(await setup(), true);
      assert.equal(
        writes.some((path) => path.endsWith("/email/routing/dns")),
        false,
      );
      assert.ok(writes.some((path) => path.endsWith("/email/routing/rules/catch_all")));
    },
    { records: [otherProviderMx] },
  ));
test("Cloudflare's own MX records still enable routing DNS", async () =>
  run(
    [disabled, disabled],
    async (setup, writes) => {
      assert.equal(await setup(), true);
      assert.ok(writes.some((path) => path.endsWith("/email/routing/dns")));
    },
    {
      records: [
        { type: "MX", name: "example.test", content: "route1.mx.cloudflare.net.", priority: 16 },
        // Another provider on a subdomain does not hold the domain's own mail.
        { ...otherProviderMx, name: "shop.example.test" },
      ],
    },
  ));
test("a published DMARC policy is kept instead of refusing setup", async () =>
  run(
    [disabled, disabled],
    async (setup, writes) => {
      assert.equal(await setup(), true);
      assert.equal(
        writes.some((path) => path.endsWith("/dns_records")),
        false,
      );
    },
    {
      records: [{ type: "TXT", name: "_dmarc.example.test", content: '"v=DMARC1; p=quarantine"' }],
      expected: [{ type: "TXT", name: "_dmarc.example.test", content: '"v=DMARC1; p=reject;"' }],
    },
  ));
test("other conflicting sending records still refuse setup", async () => {
  for (const records of [
    [{ type: "TXT", name: "_dmarc.example.test", content: '"not a policy"' }],
    [{ type: "TXT", name: "cf-bounce.example.test", content: '"v=spf1 -all"' }],
  ])
    await run(
      [disabled, disabled],
      async (setup, writes) => {
        await assert.rejects(setup, (error) => (error as { status: number }).status === 409);
        assert.equal(
          writes.some((path) => path.endsWith("/email/routing/rules/catch_all")),
          false,
        );
      },
      {
        records,
        expected: records.map((record) => ({ ...record, content: '"expected"' })),
      },
    );
});
test("records the zone lists in another form are recognised, not rewritten", async () =>
  run(
    [disabled, disabled],
    async (setup, writes) => {
      assert.equal(await setup(), true);
      assert.equal(
        writes.some((path) => path.endsWith("/dns_records")),
        false,
      );
    },
    {
      records: [
        { type: "MX", name: "cf-bounce.example.test", content: "route1.mx.cloudflare.net" },
        { type: "TXT", name: "cf-bounce._domainkey.example.test", content: '"v=DKIM1; p=AB" "CD"' },
      ],
      expected: [
        { type: "MX", name: "cf-bounce.example.test", content: "route1.mx.cloudflare.net." },
        { type: "TXT", name: "cf-bounce._domainkey.example.test", content: '"v=DKIM1; p=ABCD"' },
      ],
    },
  ));
test("an interrupted setup adds the remaining records", async () =>
  run(
    [disabled, disabled],
    async (setup, writes) => {
      assert.equal(await setup(), true);
      assert.equal(writes.filter((path) => path.endsWith("/dns_records")).length, 2);
    },
    {
      records: [
        { type: "MX", name: "cf-bounce.example.test", content: "route1.mx.cloudflare.net" },
      ],
      expected: [1, 2, 3].map((host) => ({
        type: "MX",
        name: "cf-bounce.example.test",
        content: `route${host}.mx.cloudflare.net.`,
      })),
    },
  ));
