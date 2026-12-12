import type { Miniflare } from "miniflare";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Miniflare's undici pool drops idle sockets on a 1 s timer; workerd closes
 * them after 5 s. When JavaScript runs longer than that without an I/O poll
 * (a CPU-starved host), the next request reuses the closed socket and fails
 * with ECONNRESET. Two macrotask turns guarantee one poll first, so the close
 * is seen and a fresh connection is used. Requests and responses are unchanged.
 * Install it before the first await: the binding proxy captures `dispatchFetch`
 * while Miniflare starts (ADR 0131). */
export function pollBeforeDispatch<T extends Miniflare>(mf: T): T {
  const dispatch = mf.dispatchFetch;
  mf.dispatchFetch = async (...args) => {
    await turn();
    await turn();
    return dispatch(...args);
  };
  return mf;
}
