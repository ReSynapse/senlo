import assert from "node:assert/strict";
import { test } from "node:test";
import { createMetadataServer, localCimdClient } from "../../src/egress/server.ts";
import { metadataTransport } from "../../src/worker/cimd.ts";
import type { AppBindings } from "../../src/worker/env.ts";

async function withServer(
  transport: Parameters<typeof createMetadataServer>[0],
  run: (origin: string) => Promise<void>,
) {
  const server = createMetadataServer(transport);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test("private egress rejects unsafe envelopes and bounds bodies without forwarding credentials", async () => {
  let calls = 0;
  await withServer(
    {
      transport: async (_input, init) => {
        calls++;
        assert.equal(new Headers(init?.headers).get("authorization"), null);
        return new Response("metadata", {
          headers: {
            "Content-Type": "application/json",
            ETag: '"fixture"',
            Age: "55",
            Date: "Sat, 10 Oct 2026 10:00:00 GMT",
            "Set-Cookie": "must-not-leave",
          },
        });
      },
    },
    async (origin) => {
      const call = (body: unknown) =>
        fetch(origin + "/resource", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          redirect: "manual",
        });
      for (const url of [
        "http://client.example.test/metadata",
        "https://127.0.0.1/metadata",
        "https://[::1]/metadata",
        "https://169.254.169.254/metadata",
        "https://metadata.google.internal/metadata",
        "https://client.example.test/a/../metadata",
        "https://u:p@client.example.test/metadata",
        "https://client.example.test/metadata#fragment",
      ]) {
        assert.equal((await call({ url, method: "GET", headers: [] })).status, 503);
      }
      assert.equal((await call({ url: localCimdClient, method: "POST", headers: [] })).status, 503);
      assert.equal(
        (
          await call({
            url: localCimdClient,
            method: "GET",
            headers: [["authorization", "secret"]],
          })
        ).status,
        503,
      );
      assert.equal(
        (await call({ url: localCimdClient, method: "GET", headers: [["cookie", "secret"]] }))
          .status,
        503,
      );
      assert.equal(
        (await call({ url: localCimdClient, method: "GET", headers: [], unknown: true })).status,
        503,
      );
      assert.equal((await call({ url: "X".repeat(9000), method: "GET", headers: [] })).status, 503);
      assert.equal(calls, 0);
      const valid = await call({
        url: localCimdClient,
        method: "GET",
        headers: [
          ["accept", "application/json"],
          ["if-none-match", '"previous"'],
        ],
      });
      assert.equal(valid.status, 200);
      assert.equal(await valid.text(), "metadata");
      assert.equal(valid.headers.get("etag"), '"fixture"');
      assert.equal(valid.headers.get("set-cookie"), null);
      assert.equal(valid.headers.get("age"), "55");
      assert.equal(valid.headers.get("date"), "Sat, 10 Oct 2026 10:00:00 GMT");
      assert.equal(calls, 1);
      assert.equal((await fetch(origin + "/unavailable")).status, 404);
    },
  );
  await withServer({ transport: async () => new Response("X".repeat(65537)) }, async (origin) => {
    assert.equal(
      (
        await fetch(origin + "/resource", {
          method: "POST",
          body: JSON.stringify({ url: localCimdClient, method: "GET", headers: [] }),
        })
      ).status,
      503,
    );
  });
});

test("private egress returns redirects and honors HEAD without following metadata targets", async () => {
  let calls = 0;
  await withServer(
    {
      transport: async () => {
        calls++;
        return new Response(null, {
          status: 302,
          headers: { Location: "http://127.0.0.1/private" },
        });
      },
    },
    async (origin) => {
      const response = await fetch(origin + "/resource", {
        method: "POST",
        redirect: "manual",
        body: JSON.stringify({ url: localCimdClient, method: "HEAD", headers: [] }),
      });
      assert.equal(response.status, 302);
      assert.equal(await response.text(), "");
      assert.equal(calls, 1);
    },
  );
});

test("Worker metadata transport uses only its private namespace and permitted resource headers", async () => {
  let seen: Request | null = null;
  const env = {
    CIMD_EGRESS: {
      getByName(name: string) {
        assert.equal(name, "metadata");
        return {
          async fetch(request: Request) {
            seen = request;
            return new Response("{}", { headers: { "Content-Type": "application/json" } });
          },
        };
      },
    },
  } as unknown as AppBindings;
  const transport = metadataTransport(env);
  await transport(localCimdClient, { headers: { Accept: "application/json" }, redirect: "error" });
  assert.ok(seen);
  const request = seen as Request;
  assert.equal(request.url, "http://metadata.internal/resource");
  assert.equal(request.method, "POST");
  assert.equal(request.redirect, "manual");
  assert.deepEqual(await request.json(), {
    url: localCimdClient,
    method: "GET",
    headers: [["accept", "application/json"]],
  });
  await assert.rejects(
    async () => transport(localCimdClient, { headers: { Cookie: "private-session" } }),
    /Unsupported metadata header/,
  );
  await assert.rejects(
    async () => transport(localCimdClient, { headers: { Authorization: "private-token" } }),
    /Unsupported metadata header/,
  );
  await assert.rejects(
    async () => transport(localCimdClient, { method: "POST" }),
    /Unsupported metadata method/,
  );
  await assert.rejects(
    async () => metadataTransport({} as AppBindings)(localCimdClient),
    /not configured/,
  );
  seen = null;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(async () => transport(localCimdClient, { signal: controller.signal }));
  assert.equal(seen, null, "pre-cancelled discovery cannot reach the private service");
});

test("gateway deadlines bound waiting while unresolved lookups retain their concurrency slots", async () => {
  const pending: ((response: Response) => void)[] = [];
  let hang = true;
  await withServer(
    {
      transport: () =>
        hang
          ? new Promise<Response>((resolve) => pending.push(resolve))
          : Promise.resolve(new Response("{}")),
    },
    async (origin) => {
      const call = () =>
        fetch(origin + "/resource", {
          method: "POST",
          body: JSON.stringify({ url: localCimdClient, method: "GET", headers: [] }),
        });
      const started = Date.now();
      const requests = Array.from({ length: 16 }, call);
      while (pending.length !== 16 && Date.now() - started < 3000)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(pending.length, 16);
      assert.equal((await call()).status, 429);
      const timedOut = await Promise.all(requests);
      assert.ok(timedOut.every((response) => response.status === 503));
      assert.ok(Date.now() - started < 8000, "the gateway returns at its five-second deadline");
      assert.equal((await call()).status, 429, "abandoned OS lookups cannot admit unbounded work");
      hang = false;
      for (const release of pending) release(new Response("{}"));
      assert.equal((await call()).status, 200);
    },
  );
});
