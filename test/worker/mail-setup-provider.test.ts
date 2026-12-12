import assert from "node:assert/strict";
import { test } from "node:test";
import { createMailSetupInspector } from "../../src/worker/mail-setup.ts";
import type { AppBindings } from "../../src/worker/env.ts";

const zone = "a".repeat(32),
  child = "pilot.example.test";
const route = (id = "one", address = `alex@${child}`) => ({
  id,
  enabled: true,
  matchers: [{ type: "literal", field: "to", value: address }],
  actions: [{ type: "worker", value: ["mailbox-staging"] }],
});
async function fixture(
  run: (
    inspector: NonNullable<ReturnType<typeof createMailSetupInspector>>,
    calls: { url: string; method: string; authenticated: boolean }[],
  ) => Promise<void>,
  options: {
    routes?: unknown[];
    info?: unknown;
    senderInfo?: unknown;
    zoneName?: string;
    sender?: boolean;
    mx?: string[];
  } = {},
) {
  const calls: { url: string; method: string; authenticated: boolean }[] = [];
  const env = {
    APP_ENV: "staging",
    PRODUCT_NAME: "mailbox",
    MAIL_SETUP_ZONE_ID: zone,
    MAIL_SETUP_DOMAINS: [child],
    MAIL_SETUP_READ_TOKEN: "synthetic-read-token",
  } as AppBindings;
  const previous = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input),
      rows = options.routes ?? [route()];
    const headers = new Headers(init?.headers);
    // The runtime rejects redirect:"error" before dispatch. Both public DoH
    // and credentialed provider GETs must leave redirect handling to this adapter.
    assert.equal(init?.redirect, "manual");
    calls.push({ url, method: init?.method ?? "GET", authenticated: headers.has("authorization") });
    if (url.startsWith("https://cloudflare-dns.com/")) {
      assert.equal(headers.has("authorization"), false);
      const type = new URL(url).searchParams.get("type");
      return Response.json({
        Status: 0,
        Answer:
          type === "TXT"
            ? [{ type: 16, data: '"senlo-verification=proof"' }]
            : (options.mx ?? [1, 2, 3].map((n) => `10 route${n}.mx.cloudflare.net.`)).map(
                (data) => ({ type: 15, data }),
              ),
      });
    }
    assert.ok(url.startsWith(`https://api.cloudflare.com/client/v4/zones/${zone}`));
    assert.equal(headers.get("authorization"), "Bearer synthetic-read-token");
    let result: unknown = { id: zone, name: options.zoneName ?? "example.test", status: "active" },
      result_info: unknown;
    if (url.includes("/email/sending/")) {
      result = [{ name: child, enabled: options.sender ?? true }];
      result_info = options.senderInfo;
    }
    if (url.includes("/email/routing/")) {
      result = rows;
      result_info = Object.hasOwn(options, "info")
        ? options.info
        : { page: 1, per_page: 50, count: rows.length, total_count: rows.length, total_pages: 1 };
    }
    return Response.json({
      success: true,
      result,
      ...(result_info === undefined ? {} : { result_info }),
    });
  };
  try {
    await run(createMailSetupInspector(env)!, calls);
  } finally {
    globalThis.fetch = previous;
  }
}
test("mail inspection is off without all exact purpose-scoped bindings", () => {
  assert.equal(createMailSetupInspector({} as AppBindings), null);
  assert.equal(
    createMailSetupInspector({
      MAIL_SETUP_ZONE_ID: zone,
      MAIL_SETUP_DOMAINS: [child, "other.example.test"],
      MAIL_SETUP_READ_TOKEN: "synthetic",
    } as AppBindings),
    null,
  );
});
test("literal-only readiness reads exact zone and public DNS without exposing its token", async () =>
  fixture(async (inspector, calls) => {
    assert.deepEqual(await inspector.inspect(child, "proof"), {
      ownership: true,
      sender: true,
      mx: true,
      addresses: [`alex@${child}`],
    });
    assert.ok(calls.every((call) => call.method === "GET"));
    assert.ok(
      calls.every(
        (call) => !call.url.includes("registrar") && !call.url.includes("/email/routing/dns"),
      ),
    );
  }));
test("an outside domain is refused before reads and a different parent zone cannot qualify", async () => {
  await fixture(async (inspector, calls) => {
    await assert.rejects(inspector.inspect("outside.example.test", "proof"));
    assert.equal(calls.length, 0);
  });
  await fixture(async (inspector) => assert.rejects(inspector.inspect(child, "proof")), {
    zoneName: "foreign.test",
  });
});
test("complete route counts qualify when the API omits optional total_pages", async () => {
  const routes = [
    route(),
    ...["old-a", "old-b", "old-c"].map((id) => ({ ...route(id), enabled: false })),
  ];
  await fixture(
    async (inspector) =>
      assert.deepEqual(await inspector.inspect(child, "proof"), {
        ownership: true,
        sender: true,
        mx: true,
        addresses: [`alex@${child}`],
      }),
    { routes, info: { page: 1, per_page: 50, count: 4, total_count: 4 } },
  );
});
test("omitted total_pages still requires every completeness field and consistent counts", async () => {
  const complete = { page: 1, per_page: 50, count: 1, total_count: 1 };
  for (const key of ["page", "per_page", "count", "total_count"] as const) {
    const info: Partial<typeof complete> = { ...complete };
    delete info[key];
    await fixture(async (inspector) => assert.rejects(inspector.inspect(child, "proof")), { info });
  }
  for (const info of [
    { ...complete, count: 0 },
    { ...complete, total_count: 0 },
    { ...complete, total_count: 2 },
    { ...complete, total_pages: null },
    { ...complete, total_pages: 2 },
  ])
    await fixture(async (inspector) => assert.rejects(inspector.inspect(child, "proof")), { info });
});
test("partial, inconsistent and missing route pagination cannot produce readiness", async () => {
  for (const info of [
    null,
    {},
    { page: 1, per_page: 50, count: 1, total_count: 51, total_pages: 2 },
    { page: 1, per_page: 50, count: 1, total_count: 1, total_pages: 0 },
    { page: 2, per_page: 50, count: 1, total_count: 1, total_pages: 1 },
  ])
    await fixture(async (inspector) => assert.rejects(inspector.inspect(child, "proof")), { info });
});
test("unknown rule precedence, duplicate identities and conflicting literals cannot qualify", async () => {
  await fixture(async (inspector) => assert.rejects(inspector.inspect(child, "proof")), {
    routes: [route(), { ...route("all"), matchers: [{ type: "all" }] }],
  });
  await fixture(async (inspector) => assert.rejects(inspector.inspect(child, "proof")), {
    routes: [route(), route()],
  });
  await fixture(
    async (inspector) => assert.deepEqual((await inspector.inspect(child, "proof")).addresses, []),
    {
      routes: [
        route(),
        { ...route("other"), actions: [{ type: "forward", value: ["owner@example.test"] }] },
      ],
    },
  );
});
test("disabled sender, foreign MX and contradictory sender pagination remain unready", async () => {
  await fixture(
    async (inspector) => assert.equal((await inspector.inspect(child, "proof")).sender, false),
    { sender: false },
  );
  await fixture(
    async (inspector) => assert.equal((await inspector.inspect(child, "proof")).mx, false),
    { mx: ["10 mx.foreign.test."] },
  );
  await fixture(async (inspector) => assert.rejects(inspector.inspect(child, "proof")), {
    senderInfo: { page: 1, per_page: 20, count: 1, total_count: 21, total_pages: 2 },
  });
});

test("TXT ownership uses one unauthenticated manual DoH request", async () =>
  fixture(async (inspector, calls) => {
    assert.equal(await inspector.ownership(child, "proof"), true);
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]!.url,
      `https://cloudflare-dns.com/dns-query?name=_senlo.${child}&type=TXT`,
    );
    assert.equal(calls[0]!.method, "GET");
    assert.equal(calls[0]!.authenticated, false);
  }));

test("public and credentialed redirects refuse before any follow-up or token forwarding", async () => {
  const previous = globalThis.fetch;
  try {
    for (const operation of ["ownership", "inspect"] as const)
      for (const status of [301, 302, 303, 307, 308]) {
        const calls: {
          url: string;
          method: string | undefined;
          redirect: string | undefined;
          authorization: string | null;
        }[] = [];
        const expected =
          operation === "ownership"
            ? `https://cloudflare-dns.com/dns-query?name=_senlo.${child}&type=TXT`
            : `https://api.cloudflare.com/client/v4/zones/${zone}`;
        globalThis.fetch = async (input, init) => {
          calls.push({
            url: String(input),
            method: init?.method,
            redirect: init?.redirect,
            authorization: new Headers(init?.headers).get("authorization"),
          });
          return new Response(null, {
            status,
            headers: { Location: "https://unapproved.example.test/redirect-target" },
          });
        };
        const inspector = createMailSetupInspector({
          APP_ENV: "staging",
          PRODUCT_NAME: "mailbox",
          MAIL_SETUP_ZONE_ID: zone,
          MAIL_SETUP_DOMAINS: [child],
          MAIL_SETUP_READ_TOKEN: "synthetic-read-token",
        } as AppBindings)!;
        await assert.rejects(
          operation === "ownership"
            ? inspector.ownership(child, "proof")
            : inspector.inspect(child, "proof"),
          { status: 503, message: "External mail setup could not be checked. Try again later." },
        );
        // Assert outside fetch: the adapter deliberately catches thrown fetch
        // errors, so an assertion inside the mock could otherwise be hidden.
        assert.deepEqual(calls, [
          {
            url: expected,
            method: "GET",
            redirect: "manual",
            authorization: operation === "inspect" ? "Bearer synthetic-read-token" : null,
          },
        ]);
      }
  } finally {
    globalThis.fetch = previous;
  }
});
