/** Minimal success metadata consumed by the pinned Expo cookie hook. Product
 * response bytes remain owned by the API client and are never inspected here. */
export interface NativeSessionResponseContext {
  data: undefined;
  response: Response;
  request: {
    url: string;
    method: string;
    headers: Headers;
    body: unknown;
    signal: AbortSignal;
  };
}
export interface NativeSessionFetchOptions {
  origin: string;
  fetch?: typeof fetch;
  /** Monotonic account/session authority, including pending transitions. */
  context(): unknown;
  getCookie(): string | null | undefined | Promise<string | null | undefined>;
  /** Call the original Expo onSuccess hook and verify persistence. This callback
   * already runs inside the shared queue; do not recursively call run(). */
  persist(context: NativeSessionResponseContext): void | Promise<void>;
}
export interface NativeSessionStorage<Options = unknown> {
  getItem(key: string, options?: Options): string | null;
  getItemAsync(key: string, options?: Options): Promise<string | null>;
  setItem(key: string, value: string, options?: Options): void;
  setItemAsync(key: string, value: string, options?: Options): Promise<void>;
}
/** Expo can swallow storage errors. A value-free failure revision detects even
 * failed same-value/expiry writes; raw native errors never reach SDK logging. */
export function createNativeSessionStorage<Options>(source: NativeSessionStorage<Options>) {
  let failures = 0;
  const failed = (): never => {
    failures++;
    throw new Error("Could not access secure session storage.");
  };
  const storage: NativeSessionStorage<Options> = {
    getItem(key, options) {
      try {
        return source.getItem(key, options);
      } catch {
        return failed();
      }
    },
    async getItemAsync(key, options) {
      try {
        return await source.getItemAsync(key, options);
      } catch {
        return failed();
      }
    },
    setItem(key, value, options) {
      try {
        source.setItem(key, value, options);
      } catch {
        failed();
      }
    },
    async setItemAsync(key, value, options) {
      try {
        await source.setItemAsync(key, value, options);
      } catch {
        failed();
      }
    },
  };
  return {
    storage,
    get failureRevision() {
      return failures;
    },
  };
}
const cancelled = () =>
  Object.assign(new Error("Session request cancelled."), { name: "AbortError" });

/** Native SDK hooks and product response adoption share a writer queue. Network
 * and step-up work remain outside it, and a failed write never poisons the queue. */
export function createNativeSessionFetch(options: NativeSessionFetchOptions) {
  const base = new URL(options.origin),
    send = options.fetch ?? ((input, init) => fetch(input, init));
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password)
    throw new Error("Invalid native API origin.");
  let tail = Promise.resolve();
  function run<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  function targetUrl(value: string | URL, sdk: boolean) {
    let url: URL, namespace: string;
    try {
      url = new URL(String(value), base.origin);
      namespace = decodeURIComponent(url.pathname.slice(5).split("/")[0] ?? "");
    } catch {
      throw cancelled();
    }
    if (
      url.origin !== base.origin ||
      url.username ||
      url.password ||
      url.hash ||
      !url.pathname.startsWith("/api/") ||
      namespace.includes("/") ||
      namespace.includes("\\") ||
      namespace.includes("%") ||
      (sdk ? namespace !== "auth" : namespace === "auth")
    )
      throw cancelled();
    return url;
  }
  function prepare(
    input: Parameters<typeof fetch>[0] | URL,
    init: Parameters<typeof fetch>[1],
    sdk: boolean,
  ) {
    const request = typeof input === "object" && "url" in input ? input : null,
      target = targetUrl(request ? request.url : (input as string | URL), sdk),
      headers = new Headers(init?.headers ?? request?.headers),
      signal = init?.signal ?? request?.signal ?? new AbortController().signal,
      sentCookie = headers.get("cookie") ?? "";
    let authority: unknown;
    try {
      authority = options.context();
    } catch {
      throw cancelled();
    }
    const check = () => {
      if (signal.aborted) throw cancelled();
      try {
        if (!Object.is(authority, options.context())) throw cancelled();
      } catch {
        throw cancelled();
      }
    };
    check();
    return {
      target,
      headers,
      signal,
      sentCookie,
      check,
      input: request ? input : target.href,
      init: { ...init, headers, redirect: "error" as const },
      request: {
        url: target.href,
        method: (init?.method ?? request?.method ?? "GET").toUpperCase(),
        headers,
        body: init && "body" in init ? init.body : request?.body,
        signal,
      },
    };
  }
  type Dispatch = ReturnType<typeof prepare>;
  const sdkResponses = new WeakMap<Response, Dispatch>();
  function inspectResponse(response: Response, dispatch: Dispatch, sdk: boolean) {
    dispatch.check();
    if (response.redirected || (response.status >= 300 && response.status < 400)) throw cancelled();
    if (response.url) {
      const returned = targetUrl(response.url, sdk);
      if (
        returned.origin !== dispatch.target.origin ||
        returned.pathname !== dispatch.target.pathname
      )
        throw cancelled();
    }
  }
  const credentialAction = (dispatch: Dispatch) =>
    dispatch.request.method === "POST" &&
    (/^\/api\/auth\/(?:sign-in|sign-up)(?:\/|$)/.test(dispatch.target.pathname) ||
      dispatch.target.pathname === "/api/auth/sign-out");
  async function checkCookie(dispatch: Dispatch, credentials = false) {
    dispatch.check();
    let cookie: string | null | undefined;
    try {
      cookie = await options.getCookie();
    } catch (caught) {
      dispatch.check();
      throw caught;
    }
    dispatch.check();
    if (!credentials && (cookie ?? "") !== dispatch.sentCookie) throw cancelled();
  }
  async function network(dispatch: Dispatch) {
    try {
      return await send(dispatch.input, dispatch.init);
    } catch (caught) {
      dispatch.check();
      throw caught;
    }
  }
  const productFetch: typeof fetch = async (input, init) => {
    const dispatch = prepare(input, init, false),
      response = await network(dispatch);
    inspectResponse(response, dispatch, false);
    await run(async () => {
      // Check every response, including an old 401 with no Set-Cookie, before
      // exposing it to a client that could otherwise expire a rotated session.
      await checkCookie(dispatch);
      if (!response.ok || !response.headers.get("set-cookie")) return;
      if (!dispatch.sentCookie) throw cancelled();
      try {
        await options.persist({ data: undefined, response, request: dispatch.request });
      } catch (caught) {
        dispatch.check();
        throw caught;
      }
      dispatch.check();
    });
    dispatch.check();
    return response;
  };
  const sdkFetch: typeof fetch = async (input, init) => {
    const dispatch = prepare(input, init, true),
      response = await network(dispatch);
    inspectResponse(response, dispatch, true);
    await run(() => checkCookie(dispatch, credentialAction(dispatch)));
    dispatch.check();
    sdkResponses.set(response, dispatch);
    return response;
  };
  function runSdk<T>(context: { response: Response }, operation: () => T | Promise<T>): Promise<T> {
    const dispatch = sdkResponses.get(context.response);
    sdkResponses.delete(context.response);
    if (!dispatch) return Promise.reject(cancelled());
    return run(async () => {
      await checkCookie(dispatch, credentialAction(dispatch));
      let result: T;
      try {
        result = await operation();
      } catch (caught) {
        dispatch.check();
        throw caught;
      }
      dispatch.check();
      return result;
    });
  }
  return { fetch: productFetch, sdkFetch, runSdk, run };
}
