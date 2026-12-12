import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createNativeSessionFetch,
  createNativeSessionStorage,
  type NativeSessionResponseContext,
} from "../../apps/mobile/src/native-session-fetch.ts";

const origin = "https://native.test",
  oldCookie = "better-auth.session_token=old",
  newCookie = "better-auth.session_token=new";
const abort = (caught: unknown) => caught instanceof Error && caught.name === "AbortError";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function response(
  path = "/api/account-security/verify",
  options: {
    status?: number;
    cookie?: string | null;
    url?: string;
    redirected?: boolean;
    body?: Uint8Array;
  } = {},
) {
  const result = new Response(new Uint8Array(options.body ?? [0, 1, 254, 255]).buffer, {
    status: options.status ?? 200,
    headers:
      options.cookie === null
        ? {}
        : { "set-cookie": options.cookie ?? newCookie + "; Path=/; HttpOnly" },
  });
  Object.defineProperty(result, "url", { value: options.url ?? origin + path });
  if (options.redirected) Object.defineProperty(result, "redirected", { value: true });
  return result;
}
function fixture(
  options: {
    network?: (url: string, init: RequestInit | undefined) => Response | Promise<Response>;
    persist?: (context: NativeSessionResponseContext, commit: () => void) => void | Promise<void>;
    readCookie?: () => string | Promise<string>;
  } = {},
) {
  let cookie = oldCookie,
    authority = 1,
    writes = 0,
    reads = 0;
  const requests: { url: string; init: RequestInit | undefined }[] = [],
    metadata: NativeSessionResponseContext[] = [];
  const bridge = createNativeSessionFetch({
    origin,
    context: () => authority,
    getCookie: () => {
      reads++;
      return options.readCookie ? options.readCookie() : cookie;
    },
    fetch: async (input, init) => {
      const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
      requests.push({ url, init });
      return options.network ? options.network(url, init) : response(new URL(url).pathname);
    },
    persist: async (context) => {
      writes++;
      metadata.push(context);
      const commit = () => {
        cookie = context.response.headers.get("set-cookie")!.split(";")[0]!;
      };
      if (options.persist) await options.persist(context, commit);
      else commit();
    },
  });
  return {
    bridge,
    requests,
    metadata,
    get cookie() {
      return cookie;
    },
    set cookie(value: string) {
      cookie = value;
    },
    get authority() {
      return authority;
    },
    set authority(value: number) {
      authority = value;
    },
    writes: () => writes,
    reads: () => reads,
  };
}
const product = origin + "/api/account-security/verify",
  sdkRead = origin + "/api/auth/get-session";
const request = (signal?: AbortSignal): RequestInit => ({
  method: "POST",
  headers: { Cookie: oldCookie },
  body: "{}",
  signal,
});

test("product cookie persistence completes before response exposure and leaves opaque bytes unread", async () => {
  const entered = deferred<void>(),
    release = deferred<void>(),
    raw = response();
  const f = fixture({
    network: () => raw,
    persist: async (_context, commit) => {
      entered.resolve();
      await release.promise;
      commit();
    },
  });
  let settled = false;
  const pending = f.bridge.fetch(product, request()).then((result) => {
    settled = true;
    return result;
  });
  try {
    await entered.promise;
    assert.equal(settled, false);
    assert.equal(raw.bodyUsed, false);
    assert.equal(f.cookie, oldCookie);
    assert.equal(f.requests[0]?.init?.redirect, "error");
    assert.equal(f.metadata[0]?.request.url, product);
    assert.equal(f.metadata[0]?.request.method, "POST");
    assert.equal(f.metadata[0]?.data, undefined);
    release.resolve();
    assert.equal(await pending, raw);
    assert.equal(f.cookie, newCookie);
    assert.equal(raw.bodyUsed, false);
    assert.deepEqual(new Uint8Array(await raw.arrayBuffer()), new Uint8Array([0, 1, 254, 255]));
  } finally {
    release.resolve();
    await pending;
  }
});

for (const boundary of ["sign-out", "account-switch", "new-cookie", "abort"] as const) {
  test(`held product response after ${boundary} cannot persist or be exposed`, async () => {
    const entered = deferred<void>(),
      release = deferred<void>(),
      controller = new AbortController();
    const raw = response();
    const f = fixture({
      network: async () => {
        entered.resolve();
        await release.promise;
        return raw;
      },
    });
    const pending = f.bridge.fetch(product, request(controller.signal));
    const rejected = assert.rejects(pending, abort);
    try {
      await entered.promise;
      if (boundary === "new-cookie") f.cookie = newCookie;
      else if (boundary === "abort") controller.abort();
      else {
        f.authority++;
        f.cookie = boundary === "sign-out" ? "" : "better-auth.session_token=other";
      }
      release.resolve();
      await rejected;
      assert.equal(f.writes(), 0);
      assert.equal(raw.bodyUsed, false);
    } finally {
      release.resolve();
      await rejected;
    }
  });
}

test("a queued product adoption rechecks the cookie after an earlier SDK writer", async () => {
  const entered = deferred<void>(),
    release = deferred<void>();
  const f = fixture();
  const sdkWrite = f.bridge.run(async () => {
    entered.resolve();
    await release.promise;
    f.cookie = newCookie;
  });
  await entered.promise;
  const pending = f.bridge.fetch(product, request());
  const rejected = assert.rejects(pending, abort);
  release.resolve();
  await sdkWrite;
  await rejected;
  assert.equal(f.writes(), 0);
});

test("an old product 401 without Set-Cookie cannot expire a newly rotated session", async () => {
  const entered = deferred<void>(),
    release = deferred<void>(),
    raw = response("/api/mailboxes", { status: 401, cookie: null });
  const f = fixture({
    network: async () => {
      entered.resolve();
      await release.promise;
      return raw;
    },
  });
  const pending = f.bridge.fetch(origin + "/api/mailboxes", { headers: { Cookie: oldCookie } });
  const rejected = assert.rejects(pending, abort);
  await entered.promise;
  f.cookie = newCookie;
  release.resolve();
  await rejected;
  assert.equal(f.writes(), 0);
  assert.equal(raw.bodyUsed, false);
});

test("ordinary success and refusal still check the current cookie without consuming bodies", async () => {
  for (const status of [200, 401, 403]) {
    const raw = response("/api/mailboxes", { status, cookie: status === 200 ? null : newCookie });
    const f = fixture({ network: () => raw });
    assert.equal(
      await f.bridge.fetch(origin + "/api/mailboxes", { headers: { Cookie: oldCookie } }),
      raw,
    );
    assert.equal(f.reads(), 1);
    assert.equal(f.writes(), 0);
    assert.equal(raw.bodyUsed, false);
  }
});

test("product request namespace and response origin/path/redirect boundaries reject cookie adoption", async () => {
  for (const path of [
    "https://foreign.test/api/mail",
    origin + "/api/auth",
    origin + "/api/auth/get-session",
    origin + "/api/%61uth/get-session",
    origin + "/healthz",
    "https://name:secret@native.test/api/mail",
  ]) {
    const f = fixture();
    await assert.rejects(f.bridge.fetch(path, request()), abort);
    assert.equal(f.requests.length, 0);
    assert.equal(f.writes(), 0);
  }
  for (const options of [
    { url: "https://foreign.test/api/account-security/verify" },
    { url: origin + "/api/account-security/other" },
    { redirected: true },
    { status: 302 },
  ]) {
    const raw = response(undefined, options),
      f = fixture({ network: () => raw });
    await assert.rejects(f.bridge.fetch(product, request()), abort);
    assert.equal(f.writes(), 0);
    assert.equal(raw.bodyUsed, false);
  }
});

test("encoded product IDs remain valid while anonymous Set-Cookie cannot establish a session", async () => {
  const path = "/api/mail/encoded%20id/attachments",
    raw = response(path, { cookie: null });
  const f = fixture({ network: () => raw });
  assert.equal(await f.bridge.fetch(origin + path, { headers: { Cookie: oldCookie } }), raw);
  const anonymous = fixture();
  anonymous.cookie = "";
  await assert.rejects(anonymous.bridge.fetch(product, { method: "POST" }), abort);
  assert.equal(anonymous.writes(), 0);
});

test("context failure and an aborted dispatch start no network work", async () => {
  let calls = 0;
  const bridge = createNativeSessionFetch({
    origin,
    context() {
      throw new Error("Unavailable");
    },
    getCookie: () => oldCookie,
    persist() {},
    fetch: async () => {
      calls++;
      return response();
    },
  });
  await assert.rejects(bridge.fetch(product, request()), abort);
  const f = fixture(),
    controller = new AbortController();
  controller.abort();
  await assert.rejects(f.bridge.fetch(product, request(controller.signal)), abort);
  assert.equal(calls + f.requests.length, 0);
});

test("failure in the writer queue rejects its caller but later writes still execute serially", async () => {
  const f = fixture(),
    events: string[] = [];
  const first = f.bridge.run(async () => {
    events.push("failed");
    throw new Error("Storage failed");
  });
  const second = f.bridge.run(() => {
    events.push("next");
    return 2;
  });
  await assert.rejects(first, /Storage failed/);
  assert.equal(await second, 2);
  assert.deepEqual(events, ["failed", "next"]);
});

test("SDK hook queued behind product rotation cannot reinstall its older response cookie", async () => {
  const entered = deferred<void>(),
    release = deferred<void>();
  const f = fixture({
    persist: async (_context, commit) => {
      entered.resolve();
      await release.promise;
      commit();
    },
  });
  const sdkResponse = await f.bridge.sdkFetch(sdkRead, { headers: { Cookie: oldCookie } });
  const productPending = f.bridge.fetch(product, request());
  await entered.promise;
  let staleWrites = 0;
  const sdkPending = f.bridge.runSdk({ response: sdkResponse }, () => {
    staleWrites++;
    f.cookie = oldCookie;
  });
  const rejected = assert.rejects(sdkPending, abort);
  release.resolve();
  await productPending;
  await rejected;
  assert.equal(staleWrites, 0);
  assert.equal(f.cookie, newCookie);
});

test("SDK raw old 401 is rejected before the SDK can run an error/cache handler", async () => {
  const entered = deferred<void>(),
    release = deferred<void>();
  const f = fixture({
    network: async (url) => {
      if (new URL(url).pathname === "/api/auth/get-session") {
        entered.resolve();
        await release.promise;
        return response("/api/auth/get-session", { status: 401, cookie: null });
      }
      return response();
    },
  });
  const stale = f.bridge.sdkFetch(sdkRead, { headers: { Cookie: oldCookie } });
  const rejected = assert.rejects(stale, abort);
  await entered.promise;
  await f.bridge.fetch(product, request());
  release.resolve();
  await rejected;
  assert.equal(f.cookie, newCookie);
});

for (const action of ["sign-in/email", "sign-up/email", "sign-out"] as const) {
  test(`current POST ${action} may establish or clear credentials after a cookie rotation`, async () => {
    const f = fixture(),
      url = origin + "/api/auth/" + action;
    const sdkResponse = await f.bridge.sdkFetch(url, {
      method: "POST",
      headers: { Cookie: oldCookie },
      body: "{}",
    });
    f.cookie = newCookie;
    let writes = 0;
    await f.bridge.runSdk({ response: sdkResponse }, () => {
      writes++;
      f.cookie = action === "sign-out" ? "" : "better-auth.session_token=credential";
    });
    assert.equal(writes, 1);
    assert.equal(f.cookie, action === "sign-out" ? "" : "better-auth.session_token=credential");
  });
}

test("GET credential-looking routes and old-context credential responses receive no exemption", async () => {
  const f = fixture();
  const raw = await f.bridge.sdkFetch(origin + "/api/auth/sign-out", {
    headers: { Cookie: oldCookie },
  });
  f.cookie = newCookie;
  await assert.rejects(
    f.bridge.runSdk({ response: raw }, () => {}),
    abort,
  );
  const entered = deferred<void>(),
    release = deferred<void>();
  const stale = fixture({
    network: async (url) => {
      entered.resolve();
      await release.promise;
      return response(new URL(url).pathname);
    },
  });
  const pending = stale.bridge.sdkFetch(origin + "/api/auth/sign-in/email", request());
  const rejected = assert.rejects(pending, abort);
  await entered.promise;
  stale.authority++;
  release.resolve();
  await rejected;
});

test("SDK response metadata cannot be cloned, replayed or forged from an off-route request", async () => {
  const f = fixture(),
    raw = await f.bridge.sdkFetch(sdkRead, { headers: { Cookie: oldCookie } });
  await assert.rejects(
    f.bridge.runSdk({ response: raw.clone() }, () => {}),
    abort,
  );
  let writes = 0;
  await f.bridge.runSdk({ response: raw }, () => {
    writes++;
  });
  await assert.rejects(
    f.bridge.runSdk({ response: raw }, () => {
      writes++;
    }),
    abort,
  );
  await assert.rejects(f.bridge.sdkFetch(product, request()), abort);
  assert.equal(writes, 1);
});

test("all wrapped secure-storage failures increment a value-free revision and hide underlying details", async () => {
  const privateFailure = () => {
    throw new Error("private-cookie-value");
  };
  const tracked = createNativeSessionStorage({
    getItem: privateFailure,
    getItemAsync: async () => privateFailure(),
    setItem: privateFailure,
    setItemAsync: async () => privateFailure(),
  });
  assert.equal(tracked.failureRevision, 0);
  const safe = (caught: unknown) =>
    caught instanceof Error &&
    caught.message === "Could not access secure session storage." &&
    !caught.message.includes("private-cookie-value");
  assert.throws(() => tracked.storage.getItem("cookie"), safe);
  await assert.rejects(tracked.storage.getItemAsync("cookie"), safe);
  assert.throws(() => tracked.storage.setItem("cookie", oldCookie), safe);
  await assert.rejects(tracked.storage.setItemAsync("cookie", oldCookie), safe);
  assert.equal(tracked.failureRevision, 4);
});

test("a swallowed same-value cookie refresh failure is detected even when readback appears unchanged", async () => {
  const tracked = createNativeSessionStorage({
    getItem: () => oldCookie,
    getItemAsync: async () => oldCookie,
    setItem() {
      throw new Error("Write denied");
    },
    async setItemAsync() {
      throw new Error("Write denied");
    },
  });
  const raw = response(undefined, {
    cookie: oldCookie + "; Expires=Thu, 01 Jan 2037 00:00:00 GMT; Path=/",
  });
  const f = fixture({
    network: () => raw,
    persist: async () => {
      const revision = tracked.failureRevision;
      // The pinned SDK catches low-level failures, so the facade must retain proof.
      await tracked.storage.setItemAsync("cookie", oldCookie).catch(() => {});
      assert.equal(await tracked.storage.getItemAsync("cookie"), oldCookie);
      if (tracked.failureRevision !== revision) throw new Error("Session persistence failed");
    },
  });
  await assert.rejects(f.bridge.fetch(product, request()), /Session persistence failed/);
  assert.equal(tracked.failureRevision, 1);
  assert.equal(raw.bodyUsed, false);
});

test("storage options pass through and a persistence readback failure never exposes success", async () => {
  const marker = { prompt: "synthetic" },
    seen: unknown[] = [];
  const tracked = createNativeSessionStorage({
    getItem: (_key: string, options?: typeof marker) => {
      seen.push(options);
      return oldCookie;
    },
    getItemAsync: async (_key: string, options?: typeof marker) => {
      seen.push(options);
      return oldCookie;
    },
    setItem: (_key: string, _value: string, options?: typeof marker) => {
      seen.push(options);
    },
    setItemAsync: async (_key: string, _value: string, options?: typeof marker) => {
      seen.push(options);
    },
  });
  assert.equal(tracked.storage.getItem("cookie", marker), oldCookie);
  await tracked.storage.getItemAsync("cookie", marker);
  tracked.storage.setItem("cookie", oldCookie, marker);
  await tracked.storage.setItemAsync("cookie", oldCookie, marker);
  assert.deepEqual(seen, [marker, marker, marker, marker]);
  assert.equal(tracked.failureRevision, 0);
  const f = fixture({
    persist: () => {
      throw new Error("Readback failed");
    },
  });
  await assert.rejects(f.bridge.fetch(product, request()), /Readback failed/);
  assert.equal(f.cookie, oldCookie);
});
