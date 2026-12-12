import assert from "node:assert/strict";
import { test } from "node:test";
import { createActionProofFetch } from "../../src/core/auth/action-proof-fetch.ts";
import { archiveSha256 } from "../../src/core/archive-hash.ts";
import { ApiError, createApiClient } from "../../src/core/api/client.ts";
import { defineEndpoint } from "../../src/core/api/endpoint.ts";
import { z } from "zod";
import { betterAuthPort, type BetterAuthClientLike } from "../../src/core/auth/port.ts";
const denial = () =>
  new Response(JSON.stringify({ error: { code: "action_proof_required", message: "Confirm" } }), {
    status: 403,
  });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => (resolve = yes));
  return { promise, resolve };
}

test("proof retry binds the original method, query and immutable serialized body", async () => {
  const first = deferred<Response>(),
    calls: { url: string; init: RequestInit | undefined }[] = [],
    proofs: unknown[] = [];
  const secure = createActionProofFetch({
    origin: "https://mail.example.test",
    context: () => 1,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return calls.length === 1 ? first.promise : new Response("{}");
    },
    authorize: async (action) => {
      proofs.push(action);
      return "one-proof";
    },
  });
  const target = new URL("https://mail.example.test/api/forwarding?revision=2"),
    init = {
      method: "POST",
      body: '{ "enabled": true }',
      headers: { "Content-Type": "application/json" },
    };
  const pending = secure(target, init);
  target.search = "?revision=3";
  init.body = '{"enabled":false}';
  init.method = "DELETE";
  first.resolve(denial());
  await pending;
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.url, "https://mail.example.test/api/forwarding?revision=2");
  assert.equal(calls[1]!.init!.body, '{ "enabled": true }');
  assert.equal(calls[1]!.init!.method, "POST");
  assert.equal(new Headers(calls[1]!.init!.headers).get("X-Senlo-Action-Proof"), "one-proof");
  assert.deepEqual(proofs, [
    {
      method: "POST",
      path: "/api/forwarding?revision=2",
      bodySha256: archiveSha256(new TextEncoder().encode('{ "enabled": true }')),
    },
  ]);
});

test("no unknown write or second refusal is automatically repeated; proofs are never reused", async () => {
  let calls = 0,
    authorizations = 0;
  const secure = createActionProofFetch({
    origin: "https://mail.example.test",
    context: () => 1,
    fetch: async () => {
      calls++;
      return denial();
    },
    authorize: async () => `proof-${++authorizations}`,
  });
  assert.equal(
    (await secure("/api/account-security/revoke-all", { method: "POST", body: "{}" })).status,
    403,
  );
  assert.equal(calls, 2);
  assert.equal(authorizations, 1);
  await secure("/api/forwarding", { method: "POST", body: "{}" });
  assert.equal(authorizations, 2);
  let writes = 0;
  const unknown = createActionProofFetch({
    origin: "https://mail.example.test",
    context: () => 1,
    fetch: async () => {
      writes++;
      throw new Error("connection lost");
    },
    authorize: async () => {
      throw new Error("must not authorize");
    },
  });
  await assert.rejects(unknown("/api/forwarding", { method: "POST", body: "{}" }));
  assert.equal(writes, 1);
});

test("context loss while proof is pending prevents the reviewed action dispatch", async () => {
  const proof = deferred<string>();
  let context = 1,
    writes = 0;
  const secure = createActionProofFetch({
    origin: "https://mail.example.test",
    context: () => context,
    fetch: async () => {
      writes++;
      return denial();
    },
    authorize: () => proof.promise,
  });
  const pending = secure("/api/forwarding", { method: "POST", body: "{}" });
  const rejected = assert.rejects(
    pending,
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  context++;
  proof.resolve("stale");
  await rejected;
  assert.equal(writes, 1);
});

test("per-call proof headers coexist with native cookies and do not leak to the next call", async () => {
  const headers: Headers[] = [],
    endpoint = defineEndpoint({
      method: "POST",
      path: "/api/owned",
      body: z.object({ n: z.number() }),
      response: z.object({ ok: z.literal(true) }),
    });
  const api = createApiClient({
    baseUrl: "https://mail.example.test",
    headers: () => ({ Cookie: "session=current" }),
    fetch: async (_url, init) => {
      headers.push(new Headers(init!.headers));
      return new Response('{"ok":true}');
    },
  });
  await api.call(endpoint, { body: { n: 1 }, headers: { "X-Senlo-Action-Proof": "owned-proof" } });
  await api.call(endpoint, { body: { n: 2 } });
  assert.equal(headers[0]!.get("Cookie"), "session=current");
  assert.equal(headers[0]!.get("X-Senlo-Action-Proof"), "owned-proof");
  assert.equal(headers[1]!.get("X-Senlo-Action-Proof"), null);
});

test("a cancelled confirmation keeps its actionable error and cannot dispatch a protected write", async () => {
  let writes = 0;
  const secure = createActionProofFetch({
    origin: "https://mail.example.test",
    context: () => 1,
    fetch: async () => {
      writes++;
      return denial();
    },
    authorize: async () => {
      throw new ApiError(400, "action_cancelled", "Action cancelled. Nothing was changed.");
    },
  });
  const endpoint = defineEndpoint({
    method: "POST",
    path: "/api/owned",
    body: z.object({ n: z.number() }),
    response: z.object({ ok: z.literal(true) }),
  });
  const api = createApiClient({ baseUrl: "https://mail.example.test", fetch: secure });
  await assert.rejects(
    api.call(endpoint, { body: { n: 1 } }),
    (error: unknown) => error instanceof ApiError && error.code === "action_cancelled",
  );
  assert.equal(writes, 1);
});

test("raw auth forwards a one-action proof and keeps a cancelled confirmation actionable", async () => {
  const headers = { "X-Senlo-Action-Proof": "one-action" },
    request = new AbortController();
  let seen: unknown;
  const client = {
    resetPassword: async (input: unknown) => {
      seen = input;
      return { data: {}, error: null };
    },
    signOut: async () => {
      throw new ApiError(400, "action_cancelled", "Action cancelled. Nothing was changed.");
    },
  } as unknown as BetterAuthClientLike;
  const port = betterAuthPort(client);
  await port.resetPassword("fixture-token", "fixture-password", {
    headers,
    signal: request.signal,
  });
  assert.deepEqual(seen, {
    token: "fixture-token",
    newPassword: "fixture-password",
    fetchOptions: { headers, signal: request.signal },
  });
  await assert.rejects(
    port.signOut(),
    (error: unknown) => error instanceof ApiError && error.code === "action_cancelled",
  );
});

test("a runtime without WebCrypto supplies the body digest", async () => {
  const actions: unknown[] = [];
  let calls = 0;
  const secure = createActionProofFetch({
    origin: "https://mail.example.test",
    context: () => 1,
    fetch: async () => (++calls === 1 ? denial() : new Response("{}")),
    authorize: async (action) => {
      actions.push(action);
      return "proof";
    },
    sha256: archiveSha256,
  });
  await secure("https://mail.example.test/api/forwarding", { method: "POST", body: "{}" });
  assert.deepEqual(actions, [
    {
      method: "POST",
      path: "/api/forwarding",
      bodySha256: "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a",
    },
  ]);
});
