import assert from "node:assert/strict";
import dns from "node:dns/promises";
import https from "node:https";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import type { ClientRequest, IncomingMessage } from "node:http";
import { mock, test } from "node:test";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";

test("the pinned Node transport rejects any special-use DNS answer before opening HTTPS", async () => {
  let addresses: { address: string; family: number }[] = [],
    connections = 0;
  const lookup = mock.method(dns, "lookup", async () => addresses);
  const request = mock.method(https, "request", () => {
    connections++;
    throw new Error("HTTPS must not be opened for these DNS answers");
  });
  syncBuiltinESMExports();
  try {
    for (const privateAddress of [
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "::ffff:127.0.0.1",
      "2001:db8::1",
    ]) {
      addresses = [
        { address: "1.1.1.1", family: 4 },
        { address: privateAddress, family: privateAddress.includes(":") ? 6 : 4 },
      ];
      await assert.rejects(
        async () => fetchClientMetadataResource("https://client.example.test/metadata.json"),
        /public-routable/,
      );
    }
    addresses = [];
    await assert.rejects(
      async () => fetchClientMetadataResource("https://client.example.test/metadata.json"),
      /no DNS addresses/,
    );
    assert.equal(connections, 0);
  } finally {
    lookup.mock.restore();
    request.mock.restore();
    syncBuiltinESMExports();
  }
});

test("the approved address is pinned without a second DNS lookup while original TLS identity is retained", async () => {
  let resolutions = 0,
    connections = 0;
  const controller = new AbortController();
  const approved = { address: "1.1.1.1", family: 4 };
  const lookup = mock.method(dns, "lookup", async () => {
    resolutions++;
    return resolutions === 1
      ? [approved, { address: "8.8.8.8", family: 4 }]
      : [{ address: "127.0.0.1", family: 4 }];
  });
  const request = mock.method(https, "request", (...args: unknown[]) => {
    connections++;
    const url = args[0] as URL;
    const options = args[1] as https.RequestOptions;
    const receive = args[2] as (response: IncomingMessage) => void;
    assert.equal(url.hostname, "client.example.test");
    assert.equal(options.servername, "client.example.test");
    assert.equal((options.headers as Record<string, string>).host, "client.example.test");
    assert.equal(options.agent, false, "pooled sockets cannot choose a different peer");
    assert.notEqual(options.rejectUnauthorized, false);
    assert.equal(options.signal, controller.signal);
    const pinnedLookup = options.lookup as unknown as (
      host: string,
      options: { all: boolean },
      callback: (...values: unknown[]) => void,
    ) => void;
    pinnedLookup(url.hostname, { all: true }, (error, addresses) => {
      assert.equal(error, null);
      assert.deepEqual(addresses, [approved]);
    });
    pinnedLookup(url.hostname, { all: false }, (error, address, family) => {
      assert.equal(error, null);
      assert.equal(address, approved.address);
      assert.equal(family, approved.family);
    });
    class Request extends EventEmitter {
      end() {
        queueMicrotask(() =>
          receive(
            Object.assign(Readable.from([]), {
              statusCode: 302,
              statusMessage: "Found",
              headers: { location: "http://127.0.0.1/private" },
            }) as IncomingMessage,
          ),
        );
      }
    }
    return new Request() as unknown as ClientRequest;
  });
  syncBuiltinESMExports();
  try {
    const result = await fetchClientMetadataResource("https://client.example.test/metadata.json", {
      signal: controller.signal,
      redirect: "error",
    });
    assert.equal(result.status, 302);
    await result.body?.cancel();
    assert.equal(resolutions, 1);
    assert.equal(connections, 1, "redirects must be returned without opening their target");
  } finally {
    lookup.mock.restore();
    request.mock.restore();
    syncBuiltinESMExports();
  }
});
