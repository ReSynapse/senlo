import assert from "node:assert/strict";
import test from "node:test";
import { ApiError, createApiClient } from "../../src/core/api/client.ts";
import { mailHtmlDocument } from "../../src/core/contracts/mail.ts";
import { createNote, deleteNote, listNotes } from "../support/sample-endpoints.ts";

function recordingFetch(response: () => Response) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, init });
    return response();
  }) as typeof globalThis.fetch;
  return { fetch, requests };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("builds the URL from the contract and sends JSON with extra headers", async () => {
  const { fetch, requests } = recordingFetch(() =>
    json(201, { note: { id: "n1", body: "hi", createdAt: "2026-01-01T00:00:00.000Z" } }),
  );
  const api = createApiClient({
    baseUrl: "https://api.example.com",
    fetch,
    headers: () => ({ Cookie: "session=abc" }),
  });
  const { note } = await api.call(createNote, { body: { body: "hi" } });
  assert.equal(note.id, "n1");
  assert.equal(requests[0]!.url, "https://api.example.com/api/notes");
  assert.equal(requests[0]!.init.method, "POST");
  assert.equal(requests[0]!.init.body, '{"body":"hi"}');
  const headers = requests[0]!.init.headers as Record<string, string>;
  assert.equal(headers.Cookie, "session=abc");
  assert.equal(headers["Content-Type"], "application/json");
});

test("encodes path params", async () => {
  const { fetch, requests } = recordingFetch(() => json(200, { deleted: true }));
  await createApiClient({ baseUrl: "", fetch }).call(deleteNote, { params: { id: "a/b" } });
  assert.equal(requests[0]!.url, "/api/notes/a%2Fb");
});

test("turns error bodies into ApiError with issues and request ID", async () => {
  const { fetch } = recordingFetch(() =>
    json(422, {
      error: { code: "invalid_request", message: "Bad", issues: [{ path: "body", message: "x" }] },
      requestId: "r1",
    }),
  );
  await assert.rejects(createApiClient({ baseUrl: "", fetch }).call(listNotes), (error) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 422);
    assert.equal(error.code, "invalid_request");
    assert.equal(error.requestId, "r1");
    assert.deepEqual(error.issues, [{ path: "body", message: "x" }]);
    return true;
  });
});

test("a 401 notifies onUnauthorized so the session can be dropped", async () => {
  const { fetch } = recordingFetch(() =>
    json(401, { error: { code: "unauthorized", message: "Sign in to continue." } }),
  );
  let calls = 0;
  const api = createApiClient({ baseUrl: "", fetch, onUnauthorized: () => calls++ });
  await assert.rejects(api.call(listNotes), { status: 401 });
  assert.equal(calls, 1);
});

test("rejects responses that do not match the contract", async () => {
  const { fetch } = recordingFetch(() => json(200, { notes: [{ id: 1 }] }));
  await assert.rejects(createApiClient({ baseUrl: "", fetch }).call(listNotes), {
    code: "contract_mismatch",
  });
});

test("network failures become a retryable ApiError", async () => {
  const fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof globalThis.fetch;
  await assert.rejects(createApiClient({ baseUrl: "", fetch }).call(listNotes), {
    code: "network_error",
    status: 0,
  });
});

function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const aborted = (error: unknown) => error instanceof Error && error.name === "AbortError";

test("stale or unavailable context refuses headers and dispatch", async () => {
  for (const isCurrent of [
    () => false,
    () => {
      throw new Error("Context unavailable");
    },
  ]) {
    let headers = 0,
      requests = 0;
    const api = createApiClient({
      baseUrl: "",
      headers: () => {
        headers++;
        return {};
      },
      fetch: async () => {
        requests++;
        return json(200, { notes: [] });
      },
    });
    await assert.rejects(api.call(listNotes, { isCurrent }), aborted);
    assert.equal(headers, 0);
    assert.equal(requests, 0);
  }
});

test("native header lookup retains the captured context predicate and signal", async () => {
  for (const cancel of ["predicate", "signal"] as const) {
    const entered = held<void>(),
      headers = held<Record<string, string>>(),
      controller = new AbortController();
    let current = true,
      requests = 0;
    const input = { signal: controller.signal, isCurrent: () => current },
      api = createApiClient({
        baseUrl: "",
        headers: () => {
          entered.resolve();
          return headers.promise;
        },
        fetch: async () => {
          requests++;
          return json(200, { notes: [] });
        },
      }),
      action = api.call(listNotes, input);
    await entered.promise;
    input.isCurrent = () => true;
    input.signal = new AbortController().signal;
    if (cancel === "predicate") current = false;
    else controller.abort();
    headers.resolve({ Cookie: "later-synthetic-credentials" });
    await assert.rejects(action, aborted);
    assert.equal(requests, 0);
  }
});

test("context loss during response parsing refuses success and suppresses stale unauthorized callbacks", async () => {
  for (const status of [200, 401]) {
    const entered = held<void>(),
      payload = held<unknown>();
    let current = true,
      unauthorized = 0;
    const response = json(status, {});
    response.json = () => {
      entered.resolve();
      return payload.promise;
    };
    const api = createApiClient({
        baseUrl: "",
        fetch: async () => response,
        onUnauthorized: () => unauthorized++,
      }),
      action = api.call(listNotes, { isCurrent: () => current });
    await entered.promise;
    current = false;
    payload.resolve(
      status === 200 ? { notes: [] } : { error: { code: "unauthorized", message: "Expired" } },
    );
    await assert.rejects(action, aborted);
    assert.equal(unauthorized, 0);
  }
});

test("unavailable context during a failed fetch remains cancellation rather than a retryable network error", async () => {
  const entered = held<void>(),
    wait = held<void>();
  let current = true;
  const api = createApiClient({
      baseUrl: "",
      fetch: async () => {
        entered.resolve();
        await wait.promise;
        throw new Error("Transport failed");
      },
    }),
    action = api.call(listNotes, {
      isCurrent: () => {
        if (!current) throw new Error("Context unavailable");
        return true;
      },
    });
  await entered.promise;
  current = false;
  wait.resolve();
  await assert.rejects(action, aborted);
});

test("document endpoints return the HTML text and still read JSON errors", async () => {
  const { fetch, requests } = recordingFetch(
    () => new Response("<!doctype html><p>Hi</p>", { headers: { "content-type": "text/html" } }),
  );
  const html = await createApiClient({ baseUrl: "", fetch }).call(mailHtmlDocument, {
    params: { id: "m1" },
    query: { images: "show" },
  });
  assert.equal(html, "<!doctype html><p>Hi</p>");
  assert.equal(requests[0]!.url, "/api/mail/m1/html?images=show");
  assert.equal((requests[0]!.init.headers as Record<string, string>).Accept, "text/html");
  const missing = recordingFetch(() =>
    json(404, { error: { code: "not_found", message: "Message not found." } }),
  );
  await assert.rejects(
    createApiClient({ baseUrl: "", fetch: missing.fetch }).call(mailHtmlDocument, {
      params: { id: "m1" },
      query: {},
    }),
    (error) => error instanceof ApiError && error.code === "not_found",
  );
});
