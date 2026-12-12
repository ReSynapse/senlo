import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { ApiError, createApiClient } from "../../src/core/api/client.ts";
import { defineEndpoint } from "../../src/core/api/endpoint.ts";
import { downloadOriginalMessage } from "../../src/core/contracts/mail-transfer.ts";

const bytesEndpoint = defineEndpoint({
  method: "PUT",
  path: "/api/test-bytes",
  body: z.instanceof(Uint8Array),
  requestEncoding: "bytes",
  maxRequestBytes: 100,
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
const json = (body: unknown, status: number) => new Response(JSON.stringify(body), { status });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
test("binary transport preserves zero/high bytes and sliced views instead of JSON or backing-buffer padding", async () => {
  const source = new Uint8Array([99, 0, 255, 128, 13, 10, 99]);
  const selected = source.subarray(1, 6);
  const api = createApiClient({
    baseUrl: "",
    headers: () => ({ Cookie: "session=test" }),
    fetch: async (_url, init) => {
      assert.equal(
        (init!.headers as Record<string, string>)["Content-Type"],
        "application/octet-stream",
      );
      assert.equal((init!.headers as Record<string, string>).Accept, "application/octet-stream");
      assert.equal((init!.headers as Record<string, string>).Cookie, "session=test");
      assert.deepEqual(init!.body, selected);
      return new Response(new Uint8Array(selected));
    },
  });
  assert.deepEqual(await api.call(bytesEndpoint, { body: selected }), selected);
});
test("binary download errors retain JSON API details and unauthorized context", async () => {
  const context = { account: "old" };
  let expired: unknown;
  const api = createApiClient({
    baseUrl: "",
    unauthorizedContext: () => context,
    onUnauthorized: (captured) => {
      expired = captured;
    },
    fetch: async () =>
      json(
        { error: { code: "unauthorized", message: "Sign in again." }, requestId: "request-1" },
        401,
      ),
  });
  await assert.rejects(
    api.call(downloadOriginalMessage, { params: { id: "message" } }),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 401);
      assert.equal(error.code, "unauthorized");
      assert.equal(error.requestId, "request-1");
      return true;
    },
  );
  assert.equal(expired, context);
});
test("cancellation during native credential lookup prevents binary upload from starting", async () => {
  const credentials = deferred<Record<string, string>>(),
    controller = new AbortController();
  let calls = 0;
  const api = createApiClient({
    baseUrl: "",
    headers: () => credentials.promise,
    fetch: async () => {
      calls++;
      return new Response(new Uint8Array());
    },
  });
  const sending = api.call(bytesEndpoint, { body: new Uint8Array([1]), signal: controller.signal });
  controller.abort();
  credentials.resolve({ Cookie: "new-account" });
  await assert.rejects(sending, { name: "AbortError" });
  assert.equal(calls, 0);
});
test("binary responses arriving after cancellation are discarded", async () => {
  const pending = deferred<Response>(),
    controller = new AbortController();
  const api = createApiClient({ baseUrl: "", fetch: async () => pending.promise });
  const reading = api.call(downloadOriginalMessage, {
    params: { id: "message" },
    signal: controller.signal,
  });
  controller.abort();
  pending.resolve(new Response(new Uint8Array([0, 255])));
  await assert.rejects(reading, { name: "AbortError" });
});
