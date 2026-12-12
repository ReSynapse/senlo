import assert from "node:assert/strict";
import { test } from "node:test";
import { signal } from "@preact/signals-core";
import { createApiClient } from "../../src/core/api/client.ts";
import { DomainsModel } from "../../src/core/models/domains.ts";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const domain = {
  id: "pilot",
  name: "pilot.example.test",
  state: "verified",
  verificationName: "_senlo.pilot.example.test",
  verificationValue: "proof",
  nameservers: [],
  createdAt: "2026-10-28T00:00:00Z",
};
const inspection = {
  domainId: "pilot",
  mode: "literal-only",
  ownershipVerified: true,
  senderReady: true,
  mxReady: true,
  addresses: ["alex@pilot.example.test"],
  canAdopt: true,
};
function fixture(
  options: {
    enabled?: boolean;
    inspect?: () => Promise<Response>;
    adopt?: (body: unknown) => Promise<Response>;
  } = {},
) {
  const scope = signal<string | null>("account:workspace");
  let posts = 0,
    reads = 0;
  const api = createApiClient({
    baseUrl: "",
    fetch: async (url, init) => {
      if (String(url) === "/api/domains")
        return json({
          domains: [domain],
          registrarAvailable: false,
          purchaseAvailable: false,
          defaultDomain: "example.test",
          mailSetupDomains: options.enabled === false ? [] : [domain.name],
        });
      if (String(url) === "/api/domain-orders") return json({ orders: [] });
      if (String(url).endsWith("/adopt")) {
        posts++;
        return (
          options.adopt?.(JSON.parse(String(init?.body))) ??
          json({ domain: { ...domain, state: "active" }, inspection })
        );
      }
      reads++;
      return options.inspect?.() ?? json({ inspection });
    },
  });
  return { scope, model: new DomainsModel(api, scope), posts: () => posts, reads: () => reads };
}
test("external checks remain off when not advertised by the server", async () => {
  const t = fixture({ enabled: false });
  try {
    await tick();
    assert.equal(await t.model.checkExternalSetup("pilot"), false);
    assert.equal(t.reads(), 0);
  } finally {
    t.model[Symbol.dispose]();
  }
});
