import assert from "node:assert/strict";
import test from "node:test";
import { createLogger } from "../../src/worker/observability/log.ts";
import {
  loggableTarget,
  outboundFailureFields,
  OutboundError,
  outboundFetch,
} from "../../src/worker/outbound.ts";
import {
  createJwksFetch,
  fetchJsonWebKeySet,
  jwksLibraryFailure,
  loadSigningKeys,
  resetSigningKeyUrlCache,
  SIGNING_KEY_BACKOFF_MS,
} from "../../src/worker/signing-keys.ts";

function records() {
  const entries: Record<string, unknown>[] = [];
  const log = createLogger({}, { sink: (_level, record) => entries.push(record) });
  return { entries, log };
}

function response(status: number, statusText: string, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    type: "basic",
    json: async () => body,
    body: { cancel: async () => {} },
  } as unknown as Response;
}

test("a JWKS fetch logs the URL, the status, and why an empty status is not a reason", async () => {
  resetSigningKeyUrlCache();
  const { entries, log } = records();
  const url = "https://example.net/api/auth/jwks?token=secret";
  let requested = "";
  await assert.rejects(
    () =>
      fetchJsonWebKeySet(url, {
        log,
        now: 1_000,
        fetch: async (input) => {
          requested = String(input);
          return response(403, "<none>");
        },
      }),
    (error: unknown) => {
      assert.ok(error instanceof OutboundError);
      assert.equal(error.httpStatus, 403);
      assert.equal(error.reason, "HTTP 403 with no status text");
      assert.equal(error.target, "https://example.net/api/auth/jwks");
      assert.equal(error.message.includes("<none>"), false);
      assert.equal(error.message.includes("secret"), false);
      return true;
    },
  );
  // The account id and trusted-origin list are not part of the request.
  assert.equal(requested, url);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.event, "auth.jwks_unavailable");
  assert.equal(entries[0]?.target, "https://example.net/api/auth/jwks");
  assert.equal(entries[0]?.httpStatus, 403);
  assert.equal(entries[0]?.reason, "HTTP 403 with no status text");
});

test("a JWKS network failure names the URL and does not retry during the backoff", async () => {
  resetSigningKeyUrlCache();
  const { entries, log } = records();
  let calls = 0;
  const fetch = async () => {
    calls += 1;
    throw new Error("Unknown error");
  };
  const url = "https://idp.example.test/oauth/jwks";
  await assert.rejects(() => fetchJsonWebKeySet(url, { log, now: 5_000, fetch }));
  await assert.rejects(() =>
    fetchJsonWebKeySet(url, { log, now: 5_000 + SIGNING_KEY_BACKOFF_MS - 1, fetch }),
  );
  assert.equal(calls, 1, "a burst reuses the first failure");
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.target, url);
  assert.equal(entries[0]?.reason, "ended without an HTTP response (network error)");
  assert.equal(JSON.stringify(entries).includes("Unknown error"), false);

  calls = 0;
  await assert.rejects(() =>
    fetchJsonWebKeySet(url, { log, now: 5_000 + SIGNING_KEY_BACKOFF_MS + 1, fetch }),
  );
  assert.equal(calls, 1, "the backoff expiry fetches again");
});

test("a successful key set is reused until the TTL, including by the fetch guard", async () => {
  resetSigningKeyUrlCache();
  const { entries, log } = records();
  let jwksCalls = 0;
  const keys = { keys: [{ kty: "OKP", crv: "Ed25519", x: "AA" }] };
  const guarded = createJwksFetch(async (input) => {
    const url = String(input);
    if (url.endsWith("/jwks")) {
      jwksCalls += 1;
      return response(200, "OK", keys);
    }
    return new Response("ok");
  }, log);
  const first = await guarded("https://example.net/api/auth/jwks");
  const second = await guarded("https://example.net/api/auth/jwks");
  assert.deepEqual(await first.json(), keys);
  assert.deepEqual(await second.json(), keys);
  assert.equal(jwksCalls, 1);
  assert.equal(entries.length, 0);
  assert.equal(await (await guarded("https://example.test/other")).text(), "ok");
  assert.equal(jwksCalls, 1, "a non-JWKS URL is not captured");
});

test("an in-process signing-key failure is logged once and does not use account or origin settings", async () => {
  const { entries, log } = records();
  const owner = {};
  let reads = 0;
  const read = async () => {
    reads += 1;
    throw new Error("<none>");
  };
  await assert.rejects(() => loadSigningKeys(owner, read, log, 10));
  await assert.rejects(() => loadSigningKeys(owner, read, log, 10));
  assert.equal(reads, 1);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.target, "in-process");
  assert.equal(entries[0]?.reason, "the signing-key read failed without a cause");
});

test("opaque cron failures keep the job and a reason instead of Unknown error", () => {
  const fields = outboundFailureFields(new Error("Unknown error"), "cloudflare-email-binding");
  assert.equal(fields.reason, "ended without an HTTP response (network error)");
  assert.equal(fields.target, "cloudflare-email-binding");
  assert.equal(JSON.stringify(fields).includes("Unknown error"), false);
  assert.deepEqual(jwksLibraryFailure("Jwks failed: <none>"), {
    reason: "the JWKS request failed without a status text or network error",
  });
  assert.equal(jwksLibraryFailure("Invalid callbackURL: https://example.test"), undefined);
});

test("logged targets drop queries and long opaque path segments", () => {
  assert.equal(
    loggableTarget("https://fcm.googleapis.com/fcm/send/abcdefghijklmnopqrstuvwxyz?token=1"),
    "https://fcm.googleapis.com/fcm/send/:id",
  );
});

test("an outbound fetch times out instead of hanging", async () => {
  await assert.rejects(
    () =>
      outboundFetch(
        "push.send",
        "https://updates.push.services.mozilla.com/wpush/v2/abcdefghijklmnopqrstuvwxyz",
        {
          timeoutMs: 20,
          fetch: (_input, init) =>
            new Promise((_resolve, reject) => {
              // Keeps the Node event loop alive; AbortSignal.timeout's timer does not.
              const timer = setTimeout(() => reject(new Error("still pending")), 500);
              init?.signal?.addEventListener("abort", () => {
                clearTimeout(timer);
                reject(init.signal?.reason);
              });
            }),
        },
      ),
    (error: unknown) => {
      assert.ok(error instanceof OutboundError);
      assert.equal(error.job, "push.send");
      assert.equal(error.target, "https://updates.push.services.mozilla.com/wpush/v2/:id");
      assert.equal(error.reason, "timed out before a response");
      return true;
    },
  );
});
