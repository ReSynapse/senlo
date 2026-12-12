import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { signal } from "@preact/signals-core";
import { z } from "zod";
import { ApiError, createApiClient } from "../../src/core/api/client.ts";
import { ConsentModel } from "../../src/core/models/consent.ts";
import { createForm } from "../../src/core/models/form.ts";
import { consentScopes } from "../../src/worker/oauth-scopes.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const client = (id: string) => ({
  client_id: id,
  client_name: "Registered assistant",
  redirect_host: "client.test",
  registration: "dynamic",
  scopes: ["profile:read", "mail:draft"],
});
const details = (url: unknown) => String(url).endsWith("/oauth2/consent-details");
const requested = (init?: RequestInit) =>
  new URLSearchParams(JSON.parse(init!.body as string).oauth_query).get("client_id")!;
const request = (id: string) => ({
  clientId: id,
  query: `client_id=${id}&sig=signed`,
  scopes: ["profile:read", "mail:draft"],
});

test("consent requires loaded client metadata and rejects late reads/decisions after account or request changes", async () => {
  const identity = signal<string | undefined>("first"),
    first = deferred<Response>(),
    decision = deferred<Response>();
  const calls: RequestInit[] = [];
  const api = createApiClient({
    baseUrl: "",
    fetch: async (url, init) => {
      calls.push(init!);
      if (!details(url)) return decision.promise;
      if (requested(init) === "first-client") return first.promise;
      return response(client(requested(init)));
    },
  });
  const model = new ConsentModel(api, identity);
  try {
    model.request.value = request("first-client");
    assert.equal(model.canDecide.peek(), false);
    assert.equal(await model.decide(true), null);
    identity.value = "second";
    model.request.value = request("second-client");
    await setImmediate();
    first.resolve(response(client("first-client")));
    await setImmediate();
    assert.equal(model.client.peek()?.client_id, "second-client");
    assert.equal(model.canDecide.peek(), true);
    const pending = model.decide(true);
    assert.equal(model.busy.peek(), true);
    assert.equal(await model.decide(true), null);
    assert.deepEqual(JSON.parse(calls.at(-1)!.body as string), {
      accept: true,
      oauth_query: request("second-client").query,
    });
    identity.value = undefined;
    decision.resolve(
      response({ redirect: true, url: "https://client.test/callback?code=obsolete" }),
    );
    assert.equal(await pending, null);
    assert.equal(model.client.peek(), null);
    assert.equal(model.error.peek(), null);
    assert.equal(model.busy.peek(), false);
  } finally {
    model[Symbol.dispose]();
  }
});

test("consent uses the provider URL contract, shows failures and aborts navigation after disposal", async () => {
  const identity = signal<string | undefined>("owner");
  let result = response({
    redirect: true,
    url: "https://client.test/callback?error=access_denied",
  });
  const api = createApiClient({
    baseUrl: "",
    fetch: async (url) => (details(url) ? response(client("client")) : result),
  });
  const model = new ConsentModel(api, identity);
  model.request.value = request("client");
  await setImmediate();
  assert.deepEqual(
    model.permissions.peek().map((p) => p.label),
    ["Read your name and recovery email", "Create drafts for your review"],
  );
  assert.equal(await model.decide(false), "https://client.test/callback?error=access_denied");
  result = response({ redirect_uri: "https://wrong.test/" });
  assert.equal(await model.decide(true), null);
  assert.match(model.error.peek()!, /Unexpected server response.*Restart/);
  result = response({ error: "invalid_signature" }, 401);
  assert.equal(await model.decide(true), null);
  assert.match(model.error.peek()!, /Restart the connection/);
  model[Symbol.dispose]();
  assert.equal(await model.decide(true), null);
});

test("consent lists the server's signed scopes and return host, not the address bar's", async () => {
  const identity = signal<string | undefined>("owner");
  const api = createApiClient({
    baseUrl: "",
    fetch: async () =>
      response({ ...client("client"), scopes: ["profile:read"], redirect_host: "agent.test" }),
  });
  const model = new ConsentModel(api, identity);
  try {
    model.request.value = { ...request("client"), scopes: ["calendar:manage", "mail:manage"] };
    await setImmediate();
    assert.deepEqual(
      model.permissions.peek().map((p) => p.scope),
      ["profile:read"],
    );
    assert.equal(model.client.peek()?.redirect_host, "agent.test");
  } finally {
    model[Symbol.dispose]();
  }
});

test("form continuation failures are visible and late errors cannot contaminate a reset account", async () => {
  const pending = deferred<boolean>();
  let callback = () => pending.promise;
  const form = createForm(z.object({ name: z.string() }), { name: "" }, () => callback());
  try {
    const first = form.submit();
    form.reset({ cancelPending: true });
    callback = async () => {
      throw new ApiError(0, "network_error", "Could not reach the server.");
    };
    assert.equal(await form.submit(), false);
    assert.equal(form.error.peek(), "Could not reach the server.");
    pending.reject(new ApiError(401, "expired", "Old account error"));
    assert.equal(await first, false);
    assert.equal(form.error.peek(), "Could not reach the server.");
    callback = async () => true;
    assert.equal(await form.submit(), true);
    assert.equal(form.error.peek(), null);
    assert.equal(form.submitting.peek(), false);
  } finally {
    form[Symbol.dispose]();
  }
});

test("direct grant reads decode the auth adapter boundary and fail closed for malformed scopes", () => {
  assert.deepEqual(consentScopes(["mail:read"]), ["mail:read"]);
  assert.deepEqual(consentScopes(JSON.stringify(["mail:read"])), ["mail:read"]);
  for (const bad of [
    null,
    "mail:read",
    '["mail:read",4]',
    '{"mail:read":true}',
    JSON.stringify(JSON.stringify(["mail:read"])),
  ])
    assert.deepEqual(consentScopes(bad), []);
});
